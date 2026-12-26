// Dummies for the values publicEnv() requires, for unit tests, which load no
// .env. Import it before anything else: the environment is read once, on the
// first call. A test that needs serverEnv() imports ./server instead; one
// that does not stays here, so that a page or document that starts to read
// secrets, which the Docker build and CI do not have, fails in its test.
process.env.NEXT_PUBLIC_APP_URL = "https://webhooks.cc";
process.env.NEXT_PUBLIC_WEBHOOK_URL ??= "https://go.webhooks.cc";
process.env.NEXT_PUBLIC_SUPABASE_URL ??= "https://example.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= "test-anon-key";
