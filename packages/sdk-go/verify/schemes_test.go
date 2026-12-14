package verify

import (
	"crypto/sha256"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"

	"webhooks.cc/go/internal/sigutil"
)

const specVector = "standard-webhooks, the specification's v2a example (whpk_<key>:<endpoint id>)"

func TestStandardWebhooksEndpointIDOption(t *testing.T) {
	vector := vectorNamed(t, loadVerifyVectors(t), specVector, func(v verifyVector) string { return v.Name })
	key, endpointID, _ := strings.Cut(vector.Secret, ":")
	headers := Map(vector.Headers)
	body := []byte(vector.Body)

	cases := []struct {
		name       string
		secret     string
		endpointID string
		want       bool
	}{
		{"the endpoint ID as an option", key, endpointID, true},
		{"the option wins over the suffix", key + ":ep_acme", endpointID, true},
		{"a wrong option wins over the right suffix", vector.Secret, "ep_acme", false},
		{"no endpoint ID at all", key, "", false},
		{"an empty option leaves the suffix", vector.Secret, "", true},
	}
	for _, c := range cases {
		valid, err := Signature("standard-webhooks", body, headers, Options{Secret: c.secret, EndpointID: c.endpointID})
		if err != nil || valid != c.want {
			t.Errorf("%s: valid = %v, %v; want %v", c.name, valid, err, c.want)
		}
	}
}

func TestStandardWebhooksRefuseABadPublicKey(t *testing.T) {
	body := []byte(`{}`)
	headers := Map{"webhook-id": "msg_1", "webhook-timestamp": "1767225600", "webhook-signature": "v1a,AAAA"}
	for _, secret := range []string{
		"whpk_",
		"whpk_AAAA",                              // 3 bytes
		"whpk_not base64!",                       // not base64
		"whpk_dGVzdA",                            // unpadded
		"whpk_" + strings.Repeat("A", 44) + "\n", // whitespace is not skipped
	} {
		for _, provider := range []string{"standard-webhooks", "clerk", "resend"} {
			if valid, err := Signature(provider, body, headers, Options{Secret: secret}); valid || !errors.Is(err, ErrInvalidPublicKey) {
				t.Errorf("%s with %q: valid = %v, err = %v", provider, secret, valid, err)
			}
		}
		// Refused before the headers are read.
		if _, err := Signature("standard-webhooks", body, Map{}, Options{Secret: secret}); !errors.Is(err, ErrInvalidPublicKey) {
			t.Errorf("%q without headers: %v", secret, err)
		}
	}
}

func TestAsymmetricStandardSignatures(t *testing.T) {
	got := asymmetricStandardSignatures(" v1,a  v2a,b\tv1a,c v2a, v2a,d,e x", true)
	want := []asymmetricSignature{{"v2a", "b"}, {"v1a", "c"}, {"v2a", "d,e"}}
	if !slices.Equal(got, want) {
		t.Errorf("with v2a = %q, want %q", got, want)
	}
	if got, want := asymmetricStandardSignatures(" v1,a  v2a,b\tv1a,c", false), []asymmetricSignature{{"v1a", "c"}}; !slices.Equal(got, want) {
		t.Errorf("without v2a = %q, want %q", got, want)
	}
	// Repeated headers folded with ", " leave a trailing comma on each entry but the last.
	if got, want := asymmetricStandardSignatures("v1a,b,, v1a,c", false), []asymmetricSignature{{"v1a", "b"}, {"v1a", "c"}}; !slices.Equal(got, want) {
		t.Errorf("folded v1a = %q, want %q", got, want)
	}
	// Only the first eight are kept.
	if got := asymmetricStandardSignatures(strings.Repeat("v1a,x ", 20), false); len(got) != maxAsymmetricSignatures {
		t.Errorf("kept %d, want %d", len(got), maxAsymmetricSignatures)
	}
}

func TestTwilioSignatureAlgorithm(t *testing.T) {
	for header, want := range map[string]string{
		"":                                "HMAC_SHA1",
		"key=SK123":                       "HMAC_SHA1",
		"key=SK123,algorithm=HMAC_SHA256": "HMAC_SHA256",
		" key = SK123 , algorithm = hmac_sha256 ": "hmac_sha256",
		"algorithm=,algorithm=HMAC_SHA256":        "HMAC_SHA256",
		"Algorithm=HMAC_SHA256":                   "HMAC_SHA1",
		"algorithm=a=b":                           "a=b",
	} {
		if got := TwilioSignatureAlgorithm(header); got != want {
			t.Errorf("TwilioSignatureAlgorithm(%q) = %q, want %q", header, got, want)
		}
	}
}

func TestTwilioURLCandidates(t *testing.T) {
	for url, want := range map[string][]string{
		"https://example.com/sms":                {"https://example.com/sms", "https://example.com:443/sms"},
		"https://example.com:443/sms?a=1":        {"https://example.com:443/sms?a=1", "https://example.com/sms?a=1"},
		"HTTP://example.com":                     {"HTTP://example.com", "HTTP://example.com:80"},
		"http://example.com:8080/x":              {"http://example.com:8080/x", "http://example.com/x"},
		"https://user:pw@example.com/x":          {"https://user:pw@example.com/x", "https://user:pw@example.com:443/x"},
		"https://[2001:db8::1]/x":                {"https://[2001:db8::1]/x", "https://[2001:db8::1]:443/x"},
		"https://[2001:db8::1]:443/x":            {"https://[2001:db8::1]:443/x", "https://[2001:db8::1]/x"},
		"ftp://example.com/x":                    {"ftp://example.com/x"},
		"/relative/path":                         {"/relative/path"},
		"https://example.com?bodySHA256=abc#top": {"https://example.com?bodySHA256=abc#top", "https://example.com:443?bodySHA256=abc#top"},
	} {
		if got := twilioURLCandidates(url); !slices.Equal(got, want) {
			t.Errorf("twilioURLCandidates(%q) = %q, want %q", url, got, want)
		}
	}
}

func TestTwilioJSONBodiesAndAlgorithms(t *testing.T) {
	body := []byte(`{"MessageSid":"SM123"}`)
	sum := sha256.Sum256(body)
	url := "https://example.com/hooks?bodySHA256=" + sigutil.Hex(sum[:])
	signed := sigutil.Base64(sigutil.HMACSHA256([]byte("secret"), []byte(url)))
	headers := Map{"x-twilio-signature": signed, "x-twilio-webhooks-signature-settings": "key=SK1,algorithm=HMAC_SHA256"}
	if valid, err := Signature("twilio", body, headers, Options{Secret: "secret", URL: url}); err != nil || !valid {
		t.Errorf("JSON body: valid = %v, %v", valid, err)
	}
	if valid, _ := Signature("twilio", []byte(`{"MessageSid":"SM124"}`), headers, Options{Secret: "secret", URL: url}); valid {
		t.Error("a changed JSON body verified")
	}
	headers["x-twilio-webhooks-signature-settings"] = "algorithm=HMAC_SHA512"
	if valid, err := Signature("twilio", body, headers, Options{Secret: "secret", URL: url}); err != nil || valid {
		t.Errorf("an unknown algorithm: valid = %v, %v", valid, err)
	}
}

func TestHubSpotNeedsTheURLOnlyWhenItIsSigned(t *testing.T) {
	body := []byte(`[{"eventId":1}]`)
	sum := sha256.Sum256(append([]byte("secret"), body...))
	v1 := Map{"x-hubspot-signature": sigutil.Hex(sum[:])}
	legacy := Options{Secret: "secret", HubSpotLegacy: "any"}
	if valid, err := Signature("hubspot", body, v1, legacy); err != nil || !valid {
		t.Errorf("v1 without a URL: valid = %v, %v", valid, err)
	}
	v2 := Map{"x-hubspot-signature": sigutil.Hex(sum[:]), "x-hubspot-signature-version": "V2"}
	if _, err := Signature("hubspot", body, v2, legacy); err == nil {
		t.Error("v2 without a URL did not fail")
	}
	if _, err := Signature("hubspot", body, Map{}, legacy); err == nil {
		t.Error("no signature and no URL did not fail")
	}
	// v3 takes precedence whenever it is sent.
	v1["x-hubspot-signature-v3"] = "forged"
	if valid, err := Signature("hubspot", body, v1, Options{Secret: "secret", URL: "https://example.com/", HubSpotLegacy: "any"}); err != nil || valid {
		t.Errorf("with a bad v3 beside a good v1: valid = %v, %v", valid, err)
	}
}

func TestHubSpotReadsV1AndV2OnlyWhenAsked(t *testing.T) {
	// v1 and v2 have no timestamp: a captured request that carried v3 as well
	// must not verify for good once its v3 headers are removed.
	body := []byte(`[{"eventId":1}]`)
	url := "https://example.com/hubspot"
	v1 := sha256.Sum256(append([]byte("secret"), body...))
	v2 := sha256.Sum256(append([]byte("secretPOST"+url), body...))
	for _, headers := range []Map{
		{"x-hubspot-signature": sigutil.Hex(v1[:])},
		{"x-hubspot-signature": sigutil.Hex(v2[:]), "x-hubspot-signature-version": "v2"},
	} {
		if valid, err := Signature("hubspot", body, headers, Options{Secret: "secret", URL: url}); err != nil || valid {
			t.Errorf("%v by default: valid = %v, %v", headers, valid, err)
		}
		if valid, err := Signature("hubspot", body, headers, Options{Secret: "secret", URL: url, HubSpotLegacy: "any"}); err != nil || !valid {
			t.Errorf("%v with HubSpotLegacy: valid = %v, %v", headers, valid, err)
		}
	}
	if _, err := Signature("hubspot", body, Map{"x-hubspot-signature": sigutil.Hex(v1[:])}, Options{Secret: "secret"}); err == nil {
		t.Error("v1 without HubSpotLegacy or a URL did not ask for the URL")
	}
}

func TestHubSpotReadsOnlyTheLegacyVersionAskedFor(t *testing.T) {
	// v1 covers the body alone: a v1 request captured from another of the
	// app's endpoints must not pass where v2 is expected.
	body := []byte(`[{"eventId":1}]`)
	url := "https://example.com/hubspot"
	sum1 := sha256.Sum256(append([]byte("secret"), body...))
	sum2 := sha256.Sum256(append([]byte("secretPOST"+url), body...))
	v1 := Map{"x-hubspot-signature": sigutil.Hex(sum1[:])}
	v2 := Map{"x-hubspot-signature": sigutil.Hex(sum2[:]), "x-hubspot-signature-version": "v2"}
	for _, c := range []struct {
		headers Map
		mode    string
		url     string
		want    bool
	}{
		{v2, "v2", url, true},
		{v1, "v2", url, false},
		{v1, "v1", url, true},
		{v2, "v1", url, false},
		// A refused version is answered without the URL it would not use.
		{v1, "v2", "", false},
	} {
		valid, err := Signature("hubspot", body, c.headers, Options{Secret: "secret", URL: c.url, HubSpotLegacy: c.mode})
		if err != nil || valid != c.want {
			t.Errorf("%v with %q: valid = %v, %v; want %v", c.headers, c.mode, valid, err, c.want)
		}
	}
	if _, err := Signature("hubspot", body, v1, Options{Secret: "secret", URL: url, HubSpotLegacy: "true"}); err == nil {
		t.Error("an unknown HubSpotLegacy value did not fail")
	}
}

func TestTwilioCountsARepeatedNameAndValueOnce(t *testing.T) {
	url := "https://example.com/twilio"
	body := []byte("Digits=1&Digits=2&Digits=1")
	once := sigutil.Base64(sigutil.HMACSHA1([]byte("token"), []byte(url+"Digits1Digits2")))
	twice := sigutil.Base64(sigutil.HMACSHA1([]byte("token"), []byte(url+"Digits1Digits1Digits2")))
	if valid, err := Signature("twilio", body, Map{"x-twilio-signature": once}, Options{Secret: "token", URL: url}); err != nil || !valid {
		t.Errorf("signed once: valid = %v, %v", valid, err)
	}
	if valid, _ := Signature("twilio", body, Map{"x-twilio-signature": twice}, Options{Secret: "token", URL: url}); valid {
		t.Error("signed twice verified")
	}
}

// getter is a Headers that is neither http.Header nor Map.
type getter map[string]string

func (g getter) Get(name string) string { return g[strings.ToLower(name)] }

func TestDocuSignReadsEveryHeaderKind(t *testing.T) {
	body := []byte(`{"event":"envelope-completed"}`)
	good := sigutil.Base64(sigutil.HMACSHA256([]byte("secret"), body))
	httpHeaders := http.Header{}
	httpHeaders.Add("X-Docusign-Signature-1", "other")
	httpHeaders.Add("X-DocuSign-Signature-7", "other")
	httpHeaders.Add("X-DocuSign-Signature-7", " "+good+" ")
	for name, headers := range map[string]Headers{
		"http.Header": httpHeaders,
		"Map":         Map{"X-DocuSign-Signature-2": "other", "x-docusign-signature-03": good},
		"Get only":    getter{"x-docusign-signature-1": "other", "x-docusign-signature-100": good},
	} {
		if valid, err := Signature("docusign", body, headers, Options{Secret: "secret"}); err != nil || !valid {
			t.Errorf("%s: valid = %v, %v", name, valid, err)
		}
	}
	for name, headers := range map[string]Headers{
		"index 0":   Map{"x-docusign-signature-0": good},
		"index 101": Map{"x-docusign-signature-101": good},
		"no match":  Map{"x-docusign-signature-1": "other"},
	} {
		if valid, _ := Signature("docusign", body, headers, Options{Secret: "secret"}); valid {
			t.Errorf("%s verified", name)
		}
	}
}

func TestAdyenProtocolHeaderSentEmptyFails(t *testing.T) {
	const key = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056"
	body := []byte(`{"type":"balancePlatform.accountHolder.created"}`)
	hexKey, _ := sigutil.HexToBytes(key)
	signature := sigutil.Base64(sigutil.HMACSHA256(hexKey, body))
	if valid, _ := Signature("adyen", body, Map{"hmacsignature": signature, "protocol": " hmacsha256 "}, Options{Secret: key}); !valid {
		t.Error("protocol in another case failed")
	}
	if valid, _ := Signature("adyen", body, Map{"hmacsignature": signature, "protocol": ""}, Options{Secret: key}); valid {
		t.Error("an empty protocol header verified")
	}
	if valid, _ := Signature("adyen", body, Map{"hmacsignature": signature}, Options{Secret: "not-hex"}); valid {
		t.Error("a key that is not hex verified")
	}
	// A body that is not strict UTF-8 JSON (a BOM, a bad byte) is no standard
	// notification, as in the receiver and the other SDKs, and, not being a
	// JSON object, no header-signed webhook either; nor is an array or one
	// item's colon-joined fields.
	for _, raw := range [][]byte{
		append([]byte{0xEF, 0xBB, 0xBF}, `{"notificationItems":[]}`...),
		[]byte("{\"live\":\"\xff\",\"notificationItems\":[]}"),
		[]byte("[]"),
		[]byte("7914073381342284::AcmeECOM:order-1001:2000:EUR:AUTHORISATION:true"),
	} {
		sig := sigutil.Base64(sigutil.HMACSHA256(hexKey, raw))
		if valid, _ := Signature("adyen", raw, Map{"hmacsignature": sig}, Options{Secret: key}); valid {
			t.Errorf("%q verified by its header", raw)
		}
	}
	// A standard notification ignores the header.
	if valid, _ := Signature("adyen", []byte(`{"notificationItems":[]}`), Map{"hmacsignature": signature}, Options{Secret: key}); valid {
		t.Error("an empty notificationItems verified through the header")
	}
}

func TestMailgunFormPostsTakeTheFirstValue(t *testing.T) {
	signature := sigutil.Hex(sigutil.HMACSHA256([]byte("key"), []byte("1767225600"+"tok")))
	body := []byte("timestamp=1767225600&token=tok&signature=" + signature + "&token=other")
	if valid, _ := Signature("mailgun", body, Map{}, Options{Secret: "key"}); !valid {
		t.Error("a form post did not verify")
	}
	if valid, _ := Signature("mailgun", []byte(`[1,2]`), Map{}, Options{Secret: "key"}); valid {
		t.Error("a JSON array verified")
	}
}
