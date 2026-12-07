/**
 * File modes for what the extension keeps about runs and conversations (reports, drafts, the user's messages).
 * Third audit of 0.7.0 (Gemini), hardening note: they were created with the default modes, which let other
 * accounts on a shared machine read them. Only the user's own account now. (Windows ignores these.)
 */
export const PRIVATE_DIR = 0o700;
export const PRIVATE_FILE = 0o600;
