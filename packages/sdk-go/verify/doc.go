// Package verify checks webhook signatures: those of 32 providers, and the
// signatures webhooks.cc puts on what it forwards.
//
// It is a port of the TypeScript SDK's verification, and both pass the same
// conformance tests. Pass the body as the exact bytes you received, before
// any JSON parsing; header names match in any case.
//
//	func handleStripe(w http.ResponseWriter, r *http.Request) {
//		body, err := io.ReadAll(r.Body)
//		if err != nil {
//			http.Error(w, "bad request", http.StatusBadRequest)
//			return
//		}
//		ok, err := verify.Signature("stripe", body, r.Header, verify.Options{Secret: secret})
//		if err != nil || !ok {
//			http.Error(w, "invalid signature", http.StatusUnauthorized)
//			return
//		}
//		// handle the event
//	}
//
// Signature reads what a provider sends beside the signature itself:
// Twilio's X-Twilio-Webhooks-Signature-Settings (the algorithm) and the
// bodySHA256 of a JSON post, every X-DocuSign-Signature-N, Adyen's
// hmacsignature and protocol for webhooks without notificationItems, and
// with Options.HubSpotLegacy ("v1", "v2" or "any"), HubSpot's v1 and v2
// X-HubSpot-Signature when there is no v3 one (off by default: without a
// timestamp they could be replayed with v3 removed). A GitLab
// secret that starts with whsec_ is a signing token, checked as Standard
// Webhooks. A Standard Webhooks whpk_ secret is a public key that checks the
// asymmetric v2a and v1a signatures; give the endpoint ID v2a signs as
// whpk_<key>:<endpoint id> or in Options.EndpointID. HubSpot v3 always
// refuses a signature older than five minutes. For Stripe, Calendly, Mux
// and WorkOS, set Options.Tolerance to limit a signature's age; it is off by
// default. The other providers have no age limit.
//
// What webhooks.cc forwards is checked with the endpoint's forwarding
// secret:
//
//	event, err := verify.ForwardedEmail(body, r.Header, secret)
//	if err != nil {
//		status := http.StatusUnauthorized
//		var verr *verify.Error
//		if errors.As(err, &verr) && verr.Code == verify.CodeInvalidPayload {
//			status = http.StatusBadRequest
//		}
//		http.Error(w, "invalid delivery", status)
//		return
//	}
//
// ForwardedRequest checks a request forwarded as signed JSON, ForwardedJSON
// a destination's own JSON (format "template"), and RelayedRequest a request
// relayed as it was received. A *Error says why a delivery was refused; any
// other error means the call itself was wrong, such as an empty secret.
package verify
