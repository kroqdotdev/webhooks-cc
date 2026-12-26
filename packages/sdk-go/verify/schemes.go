package verify

import (
	"bytes"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"hash"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"webhooks.cc/go/internal/jsonx"
	"webhooks.cc/go/internal/sigutil"
	"webhooks.cc/go/internal/webtext"
)

// ErrInvalidPublicKey is returned, wrapped, for a whpk_ Standard Webhooks
// secret that is not the base64 of a 32-byte Ed25519 public key. Like
// ErrEmptyKey, it means the check could not run, never a verdict.
var ErrInvalidPublicKey = errors.New("a whpk_ public key must be the base64 of a 32-byte Ed25519 key")

// lookupHeader reads one header and says whether the request carries it at
// all, so a header sent empty can be told apart from a missing one. Repeated
// headers in an http.Header are joined with ", ", as Node.js joins them, and a
// key that is not in canonical form is still found. A Headers other than
// http.Header and Map counts as carrying a header when Get returns something.
func lookupHeader(headers Headers, name string) (string, bool) {
	switch h := headers.(type) {
	case nil:
		return "", false
	case http.Header:
		values := h.Values(name)
		if len(values) == 0 {
			for key, list := range h {
				if strings.EqualFold(key, name) {
					values = list
					break
				}
			}
		}
		return strings.Join(values, ", "), len(values) > 0
	case Map:
		if value, ok := h[name]; ok {
			return value, true
		}
		for key, value := range h {
			if strings.EqualFold(key, name) {
				return value, true
			}
		}
		return "", false
	default:
		value := headers.Get(name)
		return value, value != ""
	}
}

// Twilio

// TwilioSignatureAlgorithm returns the algorithm named in Twilio's
// X-Twilio-Webhooks-Signature-Settings header (key=<id>,algorithm=<ALG>),
// read as twilio-node reads it: the first algorithm= part with a value, both
// sides trimmed. A missing header, or one without an algorithm, means
// HMAC_SHA1. Signature reads the header itself; this is for callers that
// check Twilio signatures their own way.
func TwilioSignatureAlgorithm(settingsHeader string) string {
	for _, part := range strings.Split(settingsHeader, ",") {
		key, value, found := strings.Cut(part, "=")
		if found && jsTrim(key) == "algorithm" {
			if algorithm := jsTrim(value); algorithm != "" {
				return algorithm
			}
		}
	}
	return "HMAC_SHA1"
}

// twilioHash is the hash an algorithm name selects, in any case; false for
// a name Twilio does not define.
func twilioHash(algorithm string) (func() hash.Hash, bool) {
	switch strings.ToUpper(jsTrim(algorithm)) {
	case "", "HMAC_SHA1":
		return sha1.New, true
	case "HMAC_SHA256":
		return sha256.New, true
	}
	return nil, false
}

var twilioURLPrefix = regexp.MustCompile(`(?i)^([a-z][a-z0-9+.-]*://)([^/?#]*)`)

// twilioURLCandidates is the signed URL as given, then without its port, or
// with the default port added (:443 on https, :80 on http) when it has none,
// as twilio-node tries them: Twilio may sign any of these forms. The URL is split as text, never reparsed, so the rest of
// it keeps the exact characters Twilio signed.
func twilioURLCandidates(url string) []string {
	match := twilioURLPrefix.FindStringSubmatch(url)
	if match == nil {
		return []string{url}
	}
	prefix, scheme, authority := match[0], match[1], match[2]
	userInfoEnd := strings.LastIndex(authority, "@")
	userInfo := authority[:userInfoEnd+1]
	hostAndPort := authority[userInfoEnd+1:]
	// A colon only starts the port after the closing bracket of an IPv6 literal.
	bracket := strings.LastIndex(hostAndPort, "]") + 1
	host, port := hostAndPort, ""
	if i := strings.Index(hostAndPort[bracket:], ":"); i != -1 {
		host, port = hostAndPort[:bracket+i], hostAndPort[bracket+i+1:]
	}
	rest := url[len(prefix):]
	var defaultPort string
	switch strings.ToLower(scheme) {
	case "https://":
		defaultPort = "443"
	case "http://":
		defaultPort = "80"
	default:
		return []string{url}
	}
	if port == "" {
		return []string{url, scheme + userInfo + host + ":" + defaultPort + rest}
	}
	return []string{url, scheme + userInfo + host + rest}
}

// twilioBodyHash is the bodySHA256 query parameter of a signed URL, when it
// has one.
func twilioBodyHash(url string) (string, bool) {
	queryStart := strings.Index(url, "?")
	if queryStart == -1 {
		return "", false
	}
	query := url[queryStart+1:]
	if fragment := strings.Index(query, "#"); fragment != -1 {
		query = query[:fragment]
	}
	for _, param := range webtext.FormParams(query) {
		if param[0] == "bodySHA256" {
			return param[1], true
		}
	}
	return "", false
}

// twilio checks X-Twilio-Signature. A form post signs the URL followed by
// every form parameter, sorted by name and then value, a repeated name and
// value counted once as twilio-node counts it. A JSON post signs the URL
// alone, whose bodySHA256 query parameter carries the hex SHA-256 of the raw
// body, which must match too. The URL is tried as given, without its port,
// and with the default port added when it has none.
func twilio(url string, body []byte, signatureHeader, algorithm, secret string) bool {
	if signatureHeader == "" {
		return false
	}
	newHash, ok := twilioHash(algorithm)
	if !ok {
		return false
	}
	var params [][2]string
	if bodyHash, ok := twilioBodyHash(url); ok {
		sum := sha256.Sum256(body)
		if !safeEqual(strings.ToLower(jsTrim(bodyHash)), sigutil.Hex(sum[:])) {
			return false
		}
	} else {
		params = webtext.FormParams(bodyText(body))
	}
	received := jsTrim(signatureHeader)
	valid := false
	for _, candidate := range twilioURLCandidates(url) {
		mac := hmac.New(newHash, []byte(secret))
		mac.Write([]byte(sigutil.TwilioPayload(candidate, params)))
		if safeEqual(received, sigutil.Base64(mac.Sum(nil))) {
			valid = true
		}
	}
	return valid
}

// HubSpot v1 and v2

// hubspotVersion is x-hubspot-signature-version as compared: trimmed, lower
// case, v1 when empty.
func hubspotVersion(version string) string {
	if name := strings.ToLower(jsTrim(version)); name != "" {
		return name
	}
	return "v1"
}

// hubspotLegacy checks HubSpot's x-hubspot-signature. v1 is the hex SHA-256
// (a plain hash, not an HMAC) of the client secret and the body; v2 is the
// hex SHA-256 of the client secret, method, URL (as given, not decoded as v3
// decodes it) and body. Neither has a timestamp, so neither has an age
// limit, and a request that carried v3 as well verifies here for good once
// its v3 headers are removed: Signature reads them only with
// Options.HubSpotLegacy. Any other version fails.
func hubspotLegacy(method, url string, body []byte, signatureHeader, version, secret string) bool {
	if signatureHeader == "" {
		return false
	}
	var source []byte
	switch hubspotVersion(version) {
	case "v1":
		source = concat([]byte(secret), body)
	case "v2":
		source = concat([]byte(secret+strings.ToUpper(method)+url), body)
	default:
		return false
	}
	sum := sha256.Sum256(source)
	return safeEqual(strings.ToLower(jsTrim(signatureHeader)), sigutil.Hex(sum[:]))
}

// DocuSign

var docuSignHeader = regexp.MustCompile(`(?i)^x-docusign-signature-([0-9]{1,3})$`)

func docuSignIndex(name string) bool {
	match := docuSignHeader.FindStringSubmatch(name)
	if match == nil {
		return false
	}
	index, _ := strconv.Atoi(match[1])
	return index >= 1 && index <= 100
}

// docuSignSignatures returns every X-DocuSign-Signature-<n> value (n from 1
// to 100) a request carries. A header sent more than once may arrive folded
// as "a, b", and each of its values counts: base64 has no commas. A Headers
// other than http.Header and Map is asked for each name in turn.
func docuSignSignatures(headers Headers) []string {
	var values []string
	add := func(value string) {
		for _, piece := range strings.Split(value, ",") {
			if trimmed := jsTrim(piece); trimmed != "" {
				values = append(values, trimmed)
			}
		}
	}
	switch h := headers.(type) {
	case nil:
	case http.Header:
		for name, list := range h {
			if docuSignIndex(name) {
				for _, value := range list {
					add(value)
				}
			}
		}
	case Map:
		for name, value := range h {
			if docuSignIndex(name) {
				add(value)
			}
		}
	default:
		for n := 1; n <= 100; n++ {
			add(h.Get("x-docusign-signature-" + strconv.Itoa(n)))
		}
	}
	return values
}

// docusign checks DocuSign Connect: the base64 HMAC-SHA256 of the body under
// each HMAC key the configuration has, in X-DocuSign-Signature-1 to -100 in
// no fixed order. Any one matching is enough.
func docusign(body []byte, signatures []string, secret string) bool {
	expected := hmacSHA256Base64([]byte(secret), body)
	valid := false
	for _, signature := range signatures {
		if received := jsTrim(signature); received != "" && safeEqual(received, expected) {
			valid = true
		}
	}
	return valid
}

// Mailgun

// mailgunFields checks the hex HMAC-SHA256 of timestamp + token against
// signature.
func mailgunFields(timestamp, tokenValue, signature, secret string) bool {
	if timestamp == "" || tokenValue == "" || signature == "" {
		return false
	}
	return safeEqual(strings.ToLower(signature), hmacSHA256Hex(secret, []byte(timestamp+tokenValue)))
}

// mailgun checks Mailgun's signature fields, which travel in the body. A
// JSON body (event webhooks) carries them in signature; one for a subaccount
// also carries parent-signature, made with the parent account's key, and
// either verifying is enough. A body that is not JSON is read as a
// urlencoded form (as Routes forward and store posts of messages without
// attachments arrive), with the fields at the top level. Routes posts with
// attachments (multipart/form-data) and JSON forwards with
// X-Mailgun-Signature headers are not checked.
func mailgun(body []byte, secret string) bool {
	if len(body) == 0 {
		return false
	}
	parsed, ok := parseJSON(body)
	if !ok {
		first := map[string]string{}
		for _, param := range webtext.FormParams(bodyText(body)) {
			if _, seen := first[param[0]]; !seen {
				first[param[0]] = param[1]
			}
		}
		return mailgunFields(first["timestamp"], first["token"], first["signature"], secret)
	}
	object, ok := parsed.(jsonx.Object)
	if !ok {
		return false
	}
	check := func(key string) bool {
		value, _ := object.Get(key)
		signature, ok := value.(jsonx.Object)
		if !ok {
			return false
		}
		text := func(key string) string {
			value, _ := signature.Get(key)
			s, _ := value.(string)
			return s
		}
		return mailgunFields(text("timestamp"), text("token"), text("signature"), secret)
	}
	return check("signature") || check("parent-signature")
}

// Adyen

// adyen checks an Adyen webhook. A standard notification (a body with
// notificationItems) carries a signature in each item, and every item must
// verify: one genuine item must not vouch for forged or unsigned ones in the
// batch. Other webhooks (Balance Platform, Management API) carry the base64
// HMAC-SHA256 of the raw body in the hmacsignature header, with protocol
// HmacSHA256 beside it; a protocol other than that (in any case) fails,
// such a body without the header fails as unsigned, and a body that is not a
// JSON object fails.
func adyen(body []byte, hexKey, signatureHeader, protocol string, hasProtocol bool) bool {
	var items any
	standard, isObject := false, false
	// A body that is not UTF-8 or starts with a BOM is not read as JSON, as in
	// the receiver and the TypeScript and Python SDKs (parseJSON would drop
	// the BOM and replace bad bytes).
	if utf8.Valid(body) && !bytes.HasPrefix(body, utf8BOM) {
		if parsed, ok := parseJSON(body); ok {
			if object, ok := parsed.(jsonx.Object); ok {
				isObject = true
				items, standard = object.Get("notificationItems")
			}
		}
	}
	if !standard {
		// The header carries an HMAC of the raw body, which is always a JSON
		// object. Anything else (one item's colon-joined fields, say, which
		// its own hmacSignature signs) is not such a webhook.
		if signatureHeader == "" || !isObject {
			return false
		}
		if hasProtocol && strings.ToLower(jsTrim(protocol)) != "hmacsha256" {
			return false
		}
		key, err := sigutil.HexToBytes(hexKey)
		if err != nil {
			return false
		}
		return safeEqual(jsTrim(signatureHeader), hmacSHA256Base64(key, body))
	}

	list, ok := items.([]any)
	if !ok || len(list) == 0 {
		return false
	}
	signed := 0
	for _, notification := range list {
		notificationObject, _ := notification.(jsonx.Object)
		itemValue, _ := notificationObject.Get("NotificationRequestItem")
		if _, isArray := itemValue.([]any); isArray {
			return false // an object, but without the signature
		}
		item, ok := itemValue.(jsonx.Object)
		if !ok {
			continue
		}
		additional, _ := item.Get("additionalData")
		additionalObject, _ := additional.(jsonx.Object)
		signatureValue, _ := additionalObject.Get("hmacSignature")
		signature, _ := signatureValue.(string)
		if signature == "" {
			return false
		}
		expected, err := sigutil.AdyenHMAC(item, hexKey)
		if err != nil || !safeEqual(signature, expected) {
			return false
		}
		signed++
	}
	return signed > 0
}

// Standard Webhooks

var standardPublicKey = regexp.MustCompile(`^[A-Za-z0-9+/]+={0,2}$`)

// standardWebhookPublicKey reads whpk_<base64 key>[:<endpoint id>].
func standardWebhookPublicKey(secret string) (ed25519.PublicKey, string, error) {
	encoded, endpointID, _ := strings.Cut(strings.TrimPrefix(secret, "whpk_"), ":")
	if !standardPublicKey.MatchString(encoded) || len(encoded)%4 != 0 {
		return nil, "", ErrInvalidPublicKey
	}
	key, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return nil, "", ErrInvalidPublicKey
	}
	return ed25519.PublicKey(key), endpointID, nil
}

// isJSSpace is what a JavaScript \s matches.
func isJSSpace(r rune) bool { return strings.ContainsRune(webtext.JSWhitespace, r) }

// maxAsymmetricSignatures is how many asymmetric signatures (v1a, v2a) of a
// request are checked at most: each costs an Ed25519 verify, v1a over the
// whole body.
const maxAsymmetricSignatures = 8

// asymmetricSignature is one v1a or v2a entry of a webhook-signature header.
type asymmetricSignature struct{ version, signature string }

// asymmetricStandardSignatures returns the asymmetric entries of a
// webhook-signature header that apply: every v1a, and every v2a when withV2a
// (there is an endpoint ID to check it with), in header order, the first
// maxAsymmetricSignatures only. Trailing commas are dropped from each entry
// first: repeated headers folded with ", " leave one on every entry but the
// last.
func asymmetricStandardSignatures(value string, withV2a bool) []asymmetricSignature {
	var signatures []asymmetricSignature
	for _, entry := range strings.FieldsFunc(value, isJSSpace) {
		if len(signatures) == maxAsymmetricSignatures {
			break
		}
		name, signature, found := strings.Cut(strings.TrimRight(entry, ","), ",")
		if found && signature != "" && (name == "v1a" || (withV2a && name == "v2a")) {
			signatures = append(signatures, asymmetricSignature{name, signature})
		}
	}
	return signatures
}

func ed25519Verifies(publicKey ed25519.PublicKey, signature string, message []byte) bool {
	decoded, err := sigutil.DecodeBase64(signature)
	if err != nil || len(decoded) != ed25519.SignatureSize {
		return false
	}
	return ed25519.Verify(publicKey, message, decoded)
}

// standardWebhook checks Standard Webhooks, which Clerk, Resend and GitLab
// signing tokens use too. The secret picks the scheme.
//
// A whsec_ secret (or a bare base64 one) checks the symmetric v1 signatures:
// the base64 HMAC-SHA256 of id.timestamp.body, keyed with the decoded
// secret. A secret that decodes to an empty key is an error, never a
// verdict.
//
// A whpk_ public key checks the asymmetric ones: v2a, Ed25519 over the
// SHA-256 of endpoint_id.id.timestamp.body, which needs the endpoint ID
// (endpointID, else the one written after the key; without either v2a
// signatures are not checked), and the deprecated v1a, Ed25519 over
// id.timestamp.body. A whpk_ key that is not 32 bytes of base64 is an error.
//
// Signatures of the other scheme are ignored, and any applicable one
// matching is enough; only the first 8 applicable v1a/v2a signatures (each
// an Ed25519 verify) or 32 v1 ones are checked, in header order.
func standardWebhook(body []byte, headers Headers, secret, endpointID string) (bool, error) {
	if strings.HasPrefix(secret, "whpk_") {
		publicKey, suffixID, err := standardWebhookPublicKey(secret)
		if err != nil {
			return false, fmt.Errorf("verify: %w", err)
		}
		if endpointID == "" {
			endpointID = suffixID
		}
		messageID, timestamp, signatureHeader, ok := standardWebhookHeaders(headers)
		if !ok {
			return false, nil
		}
		content := concat([]byte(messageID+"."+timestamp+"."), body)
		var digest []byte
		for _, entry := range asymmetricStandardSignatures(signatureHeader, endpointID != "") {
			message := content
			if entry.version == "v2a" {
				if digest == nil {
					sum := sha256.Sum256(concat([]byte(endpointID+"."), content))
					digest = sum[:]
				}
				message = digest
			}
			if ed25519Verifies(publicKey, entry.signature, message) {
				return true, nil
			}
		}
		return false, nil
	}

	key, err := sigutil.StandardWebhookKey(secret)
	if err != nil {
		return false, fmt.Errorf("verify: %w", err)
	}
	messageID, timestamp, signatureHeader, ok := standardWebhookHeaders(headers)
	if !ok {
		return false, nil
	}
	expected := hmacSHA256Base64(key, concat([]byte(messageID+"."+timestamp+"."), body))
	valid := false
	for _, signature := range standardSignatures(signatureHeader) {
		if safeEqual(signature, expected) {
			valid = true
		}
	}
	return valid, nil
}

func standardWebhookHeaders(headers Headers) (messageID, timestamp, signature string, ok bool) {
	messageID = header(headers, "webhook-id")
	timestamp = header(headers, "webhook-timestamp")
	signature = header(headers, "webhook-signature")
	return messageID, timestamp, signature, messageID != "" && timestamp != "" && signature != ""
}
