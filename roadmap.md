# Roadmap

Source spec: MELO AI — Transform into a fast, real-time AI assistant (uploaded 2026-11-03).

- [x] 1. Melo free — paywall/trial/limit gates removed; pricing/trial UI removed; auth, usage logging, admin kept.
- [x] 2. Guide mode rules in system prompt (one step, wait/continue, adapt).
- [x] 3. Quick actions on the Melo home screen.
- [x] 4. Internal diagnostics at /melo?debug=1.
- [x] 5. Chrome extension (MV3 side panel) in melo-extension/, CORS on /api/melo-stream + /api/speak.
- [ ] 6. Real-device test of voice + screen share + extension (needs the user's computer).
- [x] 7. Verify the extension package includes chat, microphone input, page capture, and spoken replies; JavaScript syntax checks pass.
- [x] 8. Speed up live screen-change checks, make voice barge-in cancel stale guidance, and surface Siri-style listening/speaking feedback.
- [x] 9. Add local microphone VAD barge-in, 700ms silence turn-finalization, live audio levels, and robust voice/screen-check resets; simulated-mic check passed.
