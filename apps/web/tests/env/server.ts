// The public dummies, and those for the values serverEnv() requires.
import "./public";

process.env.CAPTURE_SHARED_SECRET ??= "test-capture-secret";
process.env.SUPABASE_URL ??= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "test-service-role";
process.env.RECEIVER_INTERNAL_URL ??= "http://localhost:3001";
