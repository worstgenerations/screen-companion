import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  Mic,
  Loader2,
  MonitorUp,
  MonitorX,
  ArrowUp,
  Plus,
  Search,
  Star,
  Folder,
  FolderPlus,
  Settings,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  PanelLeft,
  Pin,
} from "lucide-react";

import { supabase } from "@/integrations/supabase/client";
import {
  listWorkspace,
  getMessages,
  createConversation,
  updateConversation,
  deleteConversation,
  saveProject,
  deleteProject,
} from "@/lib/workspace.functions";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/melo")({
  staticData: { sitemap: false },
  validateSearch: z.object({ c: z.string().uuid().optional(), debug: z.boolean().optional() }),
  head: () => ({
    meta: [
      { title: "Melo Live Screen Guide — Melo AI" },
      { name: "description", content: "Share your screen, speak naturally, and get fast, spoken next-step guidance from Melo AI." },
      { property: "og:title", content: "Melo Live Screen Guide — Melo AI" },
      { property: "og:description", content: "Share your screen, speak naturally, and get fast, spoken next-step guidance from Melo AI." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Workspace,
});

type Mode = "idle" | "listening" | "thinking" | "speaking";
type Turn = { id: string; role: "user" | "assistant"; content: string };

const PERSONALITIES = [
  { id: "classic", name: "Classic Melo", desc: "Friendly · calm" },
  { id: "playful", name: "Playful Melo", desc: "Energetic · upbeat" },
  { id: "cute", name: "Anime Melo", desc: "Cute · expressive" },
  { id: "commander", name: "Commander Melo", desc: "Strict · direct" },
  { id: "mentor", name: "Mentor Melo", desc: "Patient · explains why" },
  { id: "savage", name: "Savage Melo", desc: "Sarcastic · blunt" },
] as const;
const VOICE_TUNING: Record<string, { rate: number; pitch: number }> = {
  classic: { rate: 1.18, pitch: 1 },
  playful: { rate: 1.22, pitch: 1.25 },
  cute: { rate: 1.18, pitch: 1.5 },
  commander: { rate: 1.08, pitch: 0.7 },
  mentor: { rate: 1.02, pitch: 0.95 },
  savage: { rate: 1.17, pitch: 0.9 },
};

const FILLER = /^(uh+|um+|hmm+|mm+|okay|ok|yeah|yep|right|cool|alright|ah+|oh+|huh|so|well|thanks|thank you)[.!?, ]*$/i;
const MEANINGFUL_CELLS = 3; // changed grid cells (of 48) that count as a real UI change
const SPEED_MODES = [
  { id: "fast", name: "Fast", desc: "checks constantly, short answers", tick: 150, gap: 900, width: 1024, q: 0.6 },
  { id: "balanced", name: "Balanced", desc: "normal checks, clear steps", tick: 350, gap: 2600, width: 1024, q: 0.62 },
  { id: "deep", name: "Deep", desc: "calmer checks, detailed guidance", tick: 750, gap: 5500, width: 1024, q: 0.7 },
] as const;
type SpeedMode = (typeof SPEED_MODES)[number];
const STUCK_AFTER_MS = 15000; // no screen change for this long -> offer help
const VAD_SILENCE_MS = 700;
const VAD_MIN_RMS = 0.008;
type AudioLevel = "quiet" | "low" | "medium" | "high";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SR = any;

function Workspace() {
  const { c: convId, debug } = Route.useSearch();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const fetchWs = useServerFn(listWorkspace);
  const fetchMsgs = useServerFn(getMessages);
  const newConv = useServerFn(createConversation);
  const patchConv = useServerFn(updateConversation);
  const delConv = useServerFn(deleteConversation);
  const putProject = useServerFn(saveProject);
  const delProject = useServerFn(deleteProject);

  const ws = useQuery({ queryKey: ["workspace"], queryFn: () => fetchWs() });
  const msgs = useQuery({
    queryKey: ["messages", convId],
    queryFn: () => fetchMsgs({ data: { id: convId! } }),
    enabled: !!convId,
  });

  const [turns, setTurns] = useState<Turn[]>([]);
  useEffect(() => {
    if (!convId) setTurns([]);
    else if (msgs.data) setTurns(msgs.data.map((m) => ({ id: m.id, role: m.role as Turn["role"], content: m.content })));
  }, [convId, msgs.data]);

  const [mode, setMode] = useState<Mode>("idle");
  const [error, setError] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [micOn, setMicOn] = useState(false);
  const [audioLevel, setAudioLevel] = useState<AudioLevel>("quiet");
  const [interim, setInterim] = useState("");
  const [input, setInput] = useState("");
  const [messageQueued, setMessageQueued] = useState(false);
  const [search, setSearch] = useState("");
  const [panelOpen, setPanelOpen] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [personality, setPersonality] = useState("classic");
  const [stats, setStats] = useState({ captured: 0, sent: 0, lastMs: 0, firstMs: 0 });
  const [speed, setSpeed] = useState<SpeedMode["id"]>("fast");
  // Internal diagnostics (only rendered with ?debug=1). Never shown to normal users.
  const metricsRef = useRef({ ttft: 0, total: 0, captureMs: 0, ttsMs: 0, sttFirstMs: 0, failed: 0, cancelled: 0 });
  const [, setMetricsTick] = useState(0);
  const modeCfgRef = useRef<SpeedMode>(SPEED_MODES[0]);
  modeCfgRef.current = SPEED_MODES.find((m) => m.id === speed) ?? SPEED_MODES[0];

  const convRef = useRef(convId);
  convRef.current = convId;
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const personaRef = useRef(personality);
  personaRef.current = personality;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const streamRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const vadFrameRef = useRef<number | null>(null);
  const audioLevelRef = useRef<AudioLevel>("quiet");
  const recRef = useRef<SR>(null);
  const micWantedRef = useRef(false);
  const vadSpeechActiveRef = useRef(false);
  const voiceEndRequestedRef = useRef(false);
  const voiceTranscriptRef = useRef("");
  const lastVoiceAtRef = useRef(0);
  const busyRef = useRef(false);
  const genRef = useRef(0);
  const autoInFlightRef = useRef(false);
  const pendingRef = useRef<{ userText?: string; source: "text" | "voice" | "screen" } | null>(null);
  const interimRef = useRef("");
  const micStartedAtRef = useRef(0);
  const replyRef = useRef("");
  const lastThumbRef = useRef<Uint8ClampedArray | null>(null);
  const lastAutoRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const saved = typeof window !== "undefined" ? localStorage.getItem("melo-personality") : null;
    if (saved) setPersonality(saved);
    const sp = localStorage.getItem("melo-speed");
    if (sp === "fast" || sp === "balanced" || sp === "deep") setSpeed(sp);
  }, []);

  // ---------- screen ----------
  const grabFrame = useCallback((): string | undefined => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return undefined;
    const canvas = document.createElement("canvas");
    // Keep every preset at or below 1024px; the local diff avoids unchanged uploads.
    const scale = Math.min(1, modeCfgRef.current.width / v.videoWidth);
    canvas.width = Math.round(v.videoWidth * scale);
    canvas.height = Math.round(v.videoHeight * scale);
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    context.drawImage(v, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", modeCfgRef.current.q).split(",")[1];
  }, []);

  const stopSharing = useCallback(() => {
    if (autoInFlightRef.current) {
      genRef.current++;
      streamAbortRef.current?.abort();
      busyRef.current = false;
      autoInFlightRef.current = false;
      pendingRef.current = null;
      setMessageQueued(false);
      streamDoneRef.current = true;
      if (modeRef.current === "thinking") setMode(micWantedRef.current ? "listening" : "idle");
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    lastThumbRef.current = null;
    setSharing(false);
  }, []);

  const startSharing = useCallback(async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      streamRef.current = stream;
      stream.getVideoTracks()[0]?.addEventListener("ended", stopSharing);
      const v = videoRef.current!;
      v.srcObject = stream;
      await v.play().catch(() => {});
      setSharing(true);
      setPanelOpen(true);
    } catch {
      setError("Screen sharing was cancelled.");
    }
  }, [stopSharing]);

  // ---------- speech out ----------
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const speakTokenRef = useRef(0);
  const speakWatchRef = useRef<number | null>(null);
  const speakFetchesRef = useRef(new Set<AbortController>());

  const queueRef = useRef<{ text: string; audio: Promise<string | null> }[]>([]);
  const playingRef = useRef(false);
  const streamDoneRef = useRef(true);
  const streamAbortRef = useRef<AbortController | null>(null);

  const haltAudio = useCallback(() => {
    speakTokenRef.current++;
    if (speakWatchRef.current) window.clearTimeout(speakWatchRef.current);
    speakWatchRef.current = null;
    const a = audioRef.current;
    if (a) {
      a.pause();
      if (a.src.startsWith("blob:")) URL.revokeObjectURL(a.src);
      a.src = "";
    }
    for (const controller of speakFetchesRef.current) controller.abort();
    speakFetchesRef.current.clear();
    audioRef.current = null;
    queueRef.current = [];
    playingRef.current = false;
    window.speechSynthesis?.cancel();
  }, []);

  const stopSpeaking = useCallback(() => {
    haltAudio();
    if (!streamDoneRef.current) {
      genRef.current++;
      streamAbortRef.current?.abort();
      busyRef.current = false;
      autoInFlightRef.current = false;
      pendingRef.current = null;
      setMessageQueued(false);
      streamDoneRef.current = true;
    }
    replyRef.current = "";
    if (modeRef.current === "speaking" || modeRef.current === "thinking") {
      setMode(micWantedRef.current ? "listening" : "idle");
    }
  }, [haltAudio]);

  const fetchAudio = useCallback(async (text: string): Promise<string | null> => {
    const t0 = performance.now();
    const controller = new AbortController();
    speakFetchesRef.current.add(controller);
    try {
      const r = await fetch("/api/speak", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!r.ok) return null;
      const url = URL.createObjectURL(await r.blob());
      metricsRef.current.ttsMs = Math.round(performance.now() - t0);
      return url;
    } catch {
      return null;
    } finally {
      speakFetchesRef.current.delete(controller);
    }
  }, []);

  // Plays queued sentences one after another; the next sentence's audio is
  // already being generated while the current one plays.
  const playNext = useCallback(async () => {
    const token = speakTokenRef.current;
    if (speakWatchRef.current) window.clearTimeout(speakWatchRef.current);
    const item = queueRef.current.shift();
    if (!item) {
      playingRef.current = false;
      if (streamDoneRef.current) {
        audioRef.current = null;
        replyRef.current = "";
        setMode(micWantedRef.current ? "listening" : "idle");
      }
      return;
    }
    playingRef.current = true;
    const next = () => {
      if (token === speakTokenRef.current) void playNextRef.current();
    };
    const url = await item.audio;
    if (token !== speakTokenRef.current) {
      if (url) URL.revokeObjectURL(url);
      return;
    }
    // Watchdog: never stay stuck if a voice never reports it finished.
    speakWatchRef.current = window.setTimeout(next, Math.min(30000, 3000 + item.text.length * 90));
    const t = VOICE_TUNING[personaRef.current] ?? VOICE_TUNING["classic"]!;
    if (url) {
      const a = new Audio(url);
      a.playbackRate = Math.min(1.3, Math.max(0.85, t.rate));
      const release = () => {
        URL.revokeObjectURL(url);
        next();
      };
      a.onended = release;
      a.onerror = release;
      audioRef.current = a;
      try {
        await a.play();
        return;
      } catch {
        a.pause();
        URL.revokeObjectURL(url);
        if (audioRef.current === a) audioRef.current = null;
        /* fall through to device voice */
      }
    }
    const synth = window.speechSynthesis;
    if (!synth) return next();
    const u = new SpeechSynthesisUtterance(item.text);
    u.rate = t.rate;
    u.pitch = t.pitch;
    u.onend = next;
    u.onerror = next;
    synth.speak(u);
  }, []);
  const playNextRef = useRef(playNext);
  playNextRef.current = playNext;

  const enqueueSpeech = useCallback(
    (text: string) => {
      const s = text.trim();
      if (!s) return;
      replyRef.current += " " + s.toLowerCase();
      setMode("speaking");
      queueRef.current.push({ text: s, audio: fetchAudio(s) });
      if (!playingRef.current) void playNext();
    },
    [fetchAudio, playNext],
  );

  const speak = useCallback(
    (text: string) => {
      haltAudio();
      replyRef.current = "";
      streamDoneRef.current = true;
      enqueueSpeech(text);
    },
    [haltAudio, enqueueSpeech],
  );

  // ---------- ask ----------
  const ensureConversation = useCallback(async () => {
    if (convRef.current) return convRef.current;
    const row = await newConv({ data: {} });
    convRef.current = row.id;
    qc.setQueryData(["messages", row.id], []);
    void navigate({ to: "/melo", search: { c: row.id }, replace: true });
    return row.id;
  }, [newConv, navigate, qc]);

  const send = useCallback(
    async (opts: { userText?: string; source: "text" | "voice" | "screen"; auto?: boolean; kind?: "first" | "stuck" }) => {
      if (busyRef.current) {
        if (opts.auto) return; // never stack automatic checks
        if (autoInFlightRef.current) {
          // Your words beat a background screen check: cancel the stale one and answer you now.
          genRef.current++;
          streamAbortRef.current?.abort();
          busyRef.current = false;
          autoInFlightRef.current = false;
          streamDoneRef.current = true;
          pendingRef.current = null;
        } else {
          pendingRef.current = opts;
          setMessageQueued(true);
          return;
        }
      }
      setMessageQueued(false);
      const gen = ++genRef.current;
      const started = performance.now();
      busyRef.current = true;
      autoInFlightRef.current = !!opts.auto;
      setError(null);
      haltAudio();
      replyRef.current = "";
      setMode("thinking");
      const userText = opts.userText?.trim();
      if (userText) setTurns((p) => [...p, { id: crypto.randomUUID(), role: "user", content: userText }]);
      const slowTimer = window.setTimeout(() => {
        if (gen === genRef.current) setError("Melo is taking a little longer — using your latest screen.");
      }, 9000);
      const ctrl = new AbortController();
      streamAbortRef.current = ctrl;
      try {
        const [id, sess] = await Promise.all([ensureConversation(), supabase.auth.getSession()]);
        const tCap0 = performance.now();
        const image = streamRef.current ? grabFrame() : undefined;
        if (opts.auto && !image) return;
        if (image) {
          metricsRef.current.captureMs = Math.round(performance.now() - tCap0);
          setStats((s) => ({ ...s, sent: s.sent + 1 }));
        }
        const prompt = opts.auto
          ? opts.kind === "first"
            ? "I just started sharing my screen. Briefly say what you see and ask what I want to do, or if my goal is already clear, give the first step. Never reply SKIP."
            : opts.kind === "stuck"
              ? "My screen hasn't changed for a while — I might be stuck. If there's a clear next step toward my goal, tell me exactly what to click. If there's nothing useful to add, reply exactly SKIP."
              : "My screen just changed. If I'm on track give the next single step; if I clicked something wrong say so; if nothing needs a reaction reply exactly SKIP."
          : image
            ? `Here is my screen right now. I said: "${userText}". Answer directly using what you see — never reply SKIP.`
            : (userText ?? "");
        const res = await fetch("/api/melo-stream", {
          method: "POST",
          signal: ctrl.signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${sess.data.session?.access_token ?? ""}`,
          },
          body: JSON.stringify({
            text: prompt,
            ...(image ? { image } : {}),
            conversationId: id,
            source: opts.source,
            userText: opts.auto ? "(screen check)" : userText,
            personality: personaRef.current,
            detail: modeCfgRef.current.id,
            history: turnsRef.current.slice(-10).map(({ role, content }) => ({ role, content: content.slice(0, 4000) })),
          }),
        });
        if (gen !== genRef.current) return;
        if (!res.ok || !res.body) {
          metricsRef.current.failed++;
          const j = (await res.json().catch(() => ({}))) as { reason?: string };
          setError(
            j.reason === "rate_limited"
              ? "Too many requests — give it a few seconds."
              : j.reason === "credits"
                ? "The AI credits for this app have run out."
                : "Couldn't reach Melo. Try again.",
          );
          setMode(micWantedRef.current ? "listening" : "idle");
          return;
        }
        // Stream: show text as it arrives and speak each sentence as soon as it's complete.
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let full = "";
        let spoken = 0;
        let turnId: string | null = null;
        let decided = false;
        let silent = false;
        streamDoneRef.current = false;
        for (;;) {
          const { value, done } = await reader.read();
          if (gen !== genRef.current) {
            ctrl.abort();
            return;
          }
          if (value) full += dec.decode(value, { stream: true });
          if (!decided && (full.trim().length >= 4 || done)) {
            decided = true;
            silent = full.trim().toUpperCase().startsWith("SKIP") || !full.trim();
            if (!silent) {
              setStats((s) => ({ ...s, firstMs: Math.round(performance.now() - started) }));
              metricsRef.current.ttft = Math.round(performance.now() - started);
            }
          }
          if (decided && !silent) {
            if (!turnId) {
              const nid = crypto.randomUUID();
              turnId = nid;
              setTurns((p) => [...p, { id: nid, role: "assistant", content: full }]);
            } else {
              const tid = turnId;
              setTurns((p) => p.map((t) => (t.id === tid ? { ...t, content: full } : t)));
            }
            // speak every finished sentence (ends with . ! ? followed by space)
            const rest = full.slice(spoken);
            const re = /[^.!?]+[.!?]+["')\]]*\s+/g;
            let m: RegExpExecArray | null;
            let consumed = 0;
            while ((m = re.exec(rest))) consumed = m.index + m[0].length;
            if (consumed > 0) {
              enqueueSpeech(rest.slice(0, consumed));
              spoken += consumed;
            }
          }
          if (done) break;
        }
        streamDoneRef.current = true;
        setStats((s) => ({ ...s, lastMs: Math.round(performance.now() - started) }));
        metricsRef.current.total = Math.round(performance.now() - started);
        setError(null);
        if (silent) {
          setMode(micWantedRef.current ? "listening" : "idle");
        } else {
          const tail = full.slice(spoken);
          if (tail.trim()) enqueueSpeech(tail);
          else if (!playingRef.current) void playNext();
        }
        void qc.invalidateQueries({ queryKey: ["workspace"] });
      } catch (e) {
        if (ctrl.signal.aborted) {
          metricsRef.current.cancelled++;
          return;
        }
        if (gen !== genRef.current) return;
        streamDoneRef.current = true;
        setError(e instanceof Error ? e.message : "Something went wrong.");
        setMode(micWantedRef.current ? "listening" : "idle");
      } finally {
        window.clearTimeout(slowTimer);
        if (gen === genRef.current) {
          busyRef.current = false;
          autoInFlightRef.current = false;
          const next = pendingRef.current;
          pendingRef.current = null;
          if (next) {
            setMessageQueued(false);
            void sendRef.current(next);
          }
        }
      }
    },
    [ensureConversation, grabFrame, haltAudio, enqueueSpeech, playNext, qc],
  );
  const sendRef = useRef(send);
  sendRef.current = send;

  // Local screen awareness: tiny thumbnail every 150ms in Fast mode (never sent anywhere).
  // Region-based diff ignores cursor/clock/spinner noise; a meaningful change is
  // only analysed once the screen settles, so bursts (click → menu → submenu)
  // produce ONE request for the newest state.
  useEffect(() => {
    if (!sharing) return;
    let firstDone = false;
    let lastChangeAt = Date.now();
    let stuckNudged = false;
    let pendingChange = false;
    const W = 64, H = 36, CW = 8, CH = 6; // 8x6 grid of cells
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    const t = window.setInterval(() => {
      const v = videoRef.current;
      if (!v || !v.videoWidth) return;
      ctx.drawImage(v, 0, 0, W, H);
      const px = ctx.getImageData(0, 0, W, H).data;
      setStats((s) => ({ ...s, captured: s.captured + 1 }));
      const last = lastThumbRef.current;
      lastThumbRef.current = px;
      const now = Date.now();
      const free = !busyRef.current && !interimRef.current;
      if (!firstDone) {
        if (!free) return;
        firstDone = true;
        lastAutoRef.current = now;
        void sendRef.current({ source: "screen", auto: true, kind: "first" });
        return;
      }
      if (!last) return;
      const cells = new Float32Array((W / CW) * (H / CH));
      let total = 0;
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          const d = Math.abs(px[i]! - last[i]!) + Math.abs(px[i + 1]! - last[i + 1]!) + Math.abs(px[i + 2]! - last[i + 2]!);
          total += d;
          cells[Math.floor(y / CH) * (W / CW) + Math.floor(x / CW)]! += d;
        }
      const perCell = CW * CH * 3;
      let changedCells = 0;
      for (const v2 of cells) if (v2 / perCell > 10) changedCells++;
      const mean = total / (W * H * 3);
      const moving = mean > 1;
      if (moving) {
        lastChangeAt = now;
        stuckNudged = false;
      }
      // a cursor or clock touches 1-2 cells; menus, modals, pages touch many
      if (changedCells >= MEANINGFUL_CELLS) pendingChange = true;
      if (!free) return;
      if (pendingChange && !moving && now - lastAutoRef.current > modeCfgRef.current.gap) {
        pendingChange = false;
        lastAutoRef.current = now;
        if (modeRef.current === "speaking") {
          haltAudio();
          replyRef.current = "";
          setMode(micWantedRef.current ? "listening" : "idle");
        }
        void sendRef.current({ source: "screen", auto: true });
      } else if (!stuckNudged && now - lastChangeAt > STUCK_AFTER_MS && now - lastAutoRef.current > STUCK_AFTER_MS) {
        stuckNudged = true;
        lastAutoRef.current = now;
        void sendRef.current({ source: "screen", auto: true, kind: "stuck" });
      }
    }, modeCfgRef.current.tick);
    return () => window.clearInterval(t);
  }, [sharing, speed, haltAudio]);

  // ---------- hands-free mic ----------
  const releaseMicResources = useCallback(() => {
    if (vadFrameRef.current !== null) window.cancelAnimationFrame(vadFrameRef.current);
    vadFrameRef.current = null;
    audioSourceRef.current?.disconnect();
    audioSourceRef.current = null;
    analyserRef.current = null;
    micStreamRef.current?.getTracks().forEach((track) => track.stop());
    micStreamRef.current = null;
    const audioContext = audioContextRef.current;
    audioContextRef.current = null;
    if (audioContext && audioContext.state !== "closed") void audioContext.close().catch(() => {});
  }, []);

  const stopMic = useCallback(() => {
    micWantedRef.current = false;
    recRef.current?.stop();
    recRef.current = null;
    vadSpeechActiveRef.current = false;
    voiceEndRequestedRef.current = false;
    voiceTranscriptRef.current = "";
    lastVoiceAtRef.current = 0;
    interimRef.current = "";
    releaseMicResources();
    setMicOn(false);
    setInterim("");
    audioLevelRef.current = "quiet";
    setAudioLevel("quiet");
    if (modeRef.current === "listening") setMode("idle");
  }, [releaseMicResources]);

  const interruptForUser = useCallback(() => {
    if (!busyRef.current && !playingRef.current && modeRef.current !== "speaking" && modeRef.current !== "thinking") return;
    haltAudio();
    if (busyRef.current) {
      genRef.current++;
      streamAbortRef.current?.abort();
      busyRef.current = false;
      autoInFlightRef.current = false;
      pendingRef.current = null;
      setMessageQueued(false);
      streamDoneRef.current = true;
    }
    replyRef.current = "";
    setError(null);
    setMode("listening");
  }, [haltAudio]);

  const startMic = useCallback(async () => {
    if (micWantedRef.current) return;
    setError(null);
    const W = window as unknown as { SpeechRecognition?: SR; webkitSpeechRecognition?: SR };
    const Ctor = W.SpeechRecognition ?? W.webkitSpeechRecognition;
    if (!Ctor) {
      setError("Hands-free voice needs Chrome or Edge on a computer. You can still type.");
      return;
    }
    let micStream: MediaStream;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
      });
    } catch {
      setError("I need microphone access. Allow it and try again.");
      return;
    }
    try {
      micStreamRef.current = micStream;
      const audioContext = new AudioContext();
      audioContextRef.current = audioContext;
      await audioContext.resume();
      const source = audioContext.createMediaStreamSource(micStream);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.25;
      source.connect(analyser);
      audioSourceRef.current = source;
      analyserRef.current = analyser;

      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = navigator.language || "en-US";
      rec.onresult = (e: SR) => {
        const finals: string[] = [];
        let partial = "";
        for (let i = 0; i < e.results.length; i++) {
          const result = e.results[i];
          const text: string = result[0].transcript.trim();
          if (result.isFinal) finals.push(text);
          else partial += `${text} `;
        }
        voiceTranscriptRef.current = finals.join(" ").trim();
        const heard = [voiceTranscriptRef.current, partial.trim()].filter(Boolean).join(" ").trim();
        interimRef.current = heard;
        setInterim(heard);
        if (heard && !metricsRef.current.sttFirstMs) {
          metricsRef.current.sttFirstMs = Date.now() - micStartedAtRef.current;
        }
        if (
          partial.trim().split(/\s+/).filter(Boolean).length >= 2 &&
          !replyRef.current.includes(partial.trim().toLowerCase())
        ) {
          interruptForUser();
        }
      };
      rec.onerror = (e: SR) => {
        if (e.error === "not-allowed") {
          setError("Microphone blocked. Allow it in your browser.");
          stopMic();
        }
      };
      rec.onend = () => {
        const text = (interimRef.current || voiceTranscriptRef.current).trim();
        voiceEndRequestedRef.current = false;
        voiceTranscriptRef.current = "";
        interimRef.current = "";
        setInterim("");
        if (text && !FILLER.test(text) && !(replyRef.current && replyRef.current.includes(text.toLowerCase()))) {
          haltAudio();
          replyRef.current = "";
          void sendRef.current({ userText: text, source: "voice" });
        }
        if (micWantedRef.current) {
          try {
            rec.start();
          } catch {
            /* already running */
          }
        }
      };
      recRef.current = rec;
      micWantedRef.current = true;
      rec.start();
      setMicOn(true);
      micStartedAtRef.current = Date.now();
      if (modeRef.current === "idle") setMode("listening");

      const samples = new Uint8Array(analyser.fftSize);
      let smoothedLevel = 0;
      let noiseFloor = 0.003;
      let voicedFrames = 0;
      let lastLevelPaint = 0;
      const monitor = () => {
        const activeAnalyser = analyserRef.current;
        if (!micWantedRef.current || !activeAnalyser) return;
        activeAnalyser.getByteTimeDomainData(samples);
        let sumSquares = 0;
        for (const sample of samples) {
          const normalized = (sample - 128) / 128;
          sumSquares += normalized * normalized;
        }
        const rms = Math.sqrt(sumSquares / samples.length);
        smoothedLevel = smoothedLevel * 0.65 + rms * 0.35;
        const threshold = Math.max(VAD_MIN_RMS, noiseFloor * 1.7 + 0.003);
        const now = performance.now();
        if (smoothedLevel > threshold) {
          voicedFrames++;
          lastVoiceAtRef.current = now;
          if (voicedFrames >= 3 && !vadSpeechActiveRef.current) {
            vadSpeechActiveRef.current = true;
            interruptForUser();
          }
        } else {
          voicedFrames = 0;
          if (!vadSpeechActiveRef.current) noiseFloor = noiseFloor * 0.96 + smoothedLevel * 0.04;
          if (vadSpeechActiveRef.current && now - lastVoiceAtRef.current >= VAD_SILENCE_MS) {
            vadSpeechActiveRef.current = false;
            voiceEndRequestedRef.current = true;
            recRef.current?.stop();
          }
        }
        const nextLevel: AudioLevel =
          smoothedLevel < threshold * 0.75 ? "quiet" : smoothedLevel < threshold * 1.5 ? "low" : smoothedLevel < threshold * 2.5 ? "medium" : "high";
        if (nextLevel !== audioLevelRef.current && now - lastLevelPaint > 45) {
          audioLevelRef.current = nextLevel;
          setAudioLevel(nextLevel);
          lastLevelPaint = now;
        }
        vadFrameRef.current = window.requestAnimationFrame(monitor);
      };
      vadFrameRef.current = window.requestAnimationFrame(monitor);
    } catch {
      micWantedRef.current = false;
      recRef.current?.stop();
      recRef.current = null;
      vadSpeechActiveRef.current = false;
      voiceEndRequestedRef.current = false;
      voiceTranscriptRef.current = "";
      interimRef.current = "";
      releaseMicResources();
      setMicOn(false);
      setInterim("");
      audioLevelRef.current = "quiet";
      setAudioLevel("quiet");
      setError("Microphone audio could not start. Check browser access and try again.");
    }
  }, [haltAudio, interruptForUser, releaseMicResources, stopMic]);

  useEffect(
    () => () => {
      micWantedRef.current = false;
      recRef.current?.stop();
      releaseMicResources();
      haltAudio();
      streamRef.current?.getTracks().forEach((t) => t.stop());
    },
    [haltAudio, releaseMicResources],
  );

  // reset per conversation switch
  useEffect(() => {
    haltAudio();
    textareaRef.current?.focus();
  }, [convId]);

  // keep the diagnostics panel live while it's open
  useEffect(() => {
    if (!debug) return;
    const t = window.setInterval(() => setMetricsTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [debug]);

  const submitText = () => {
    const t = input.trim();
    if (!t) return;
    setInput("");
    void send({ userText: t, source: "text" });
    textareaRef.current?.focus();
  };

  // Quick action: make sure the screen is connected (so Melo can see), then ask.
  const quickAsk = (prompt?: string) => {
    void (async () => {
      setError(null);
      if (!sharing) await startSharing();
      if (prompt) void send({ userText: prompt, source: "text" });
    })();
  };
  const lastConv = (ws.data?.conversations ?? [])[0];

  // ---------- sidebar data ----------
  const projects = (ws.data?.projects ?? []).filter((p) => !p.archived);
  const convs = useMemo(
    () => (ws.data?.conversations ?? []).filter((c) => !c.archived && c.title.toLowerCase().includes(search.toLowerCase())),
    [ws.data, search],
  );
  const refresh = () => void qc.invalidateQueries({ queryKey: ["workspace"] });

  const goNew = () => {
    haltAudio();
    void navigate({ to: "/melo", search: {} });
  };

  const convMenu = (c: { id: string; title: string; favorite: boolean; project_id: string | null }) => (
    <DropdownMenu>
      <DropdownMenuTrigger className="rounded p-1 opacity-0 hover:bg-accent group-hover:opacity-100 data-[state=open]:opacity-100" aria-label="Chat options">
        <MoreHorizontal className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          onClick={async () => {
            const t = prompt("Rename chat", c.title);
            if (t?.trim()) {
              await patchConv({ data: { id: c.id, title: t.trim() } });
              refresh();
            }
          }}
        >
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem onClick={async () => (await patchConv({ data: { id: c.id, favorite: !c.favorite } }), refresh())}>
          {c.favorite ? "Remove from favorites" : "Add to favorites"}
        </DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Move to project</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem onClick={async () => (await patchConv({ data: { id: c.id, projectId: null } }), refresh())}>No project</DropdownMenuItem>
            {projects.map((p) => (
              <DropdownMenuItem key={p.id} onClick={async () => (await patchConv({ data: { id: c.id, projectId: p.id } }), refresh())}>
                {p.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuItem onClick={async () => (await patchConv({ data: { id: c.id, archived: true } }), refresh(), c.id === convId && goNew())}>
          Archive
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="text-destructive"
          onClick={async () => {
            if (!confirm("Delete this chat permanently?")) return;
            await delConv({ data: { id: c.id } });
            refresh();
            if (c.id === convId) goNew();
          }}
        >
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const convRow = (c: (typeof convs)[number], indent = false) => (
    <div
      key={c.id}
      className={cn(
        "group flex items-center gap-1 rounded-lg pr-1 text-sm",
        indent && "ml-4",
        c.id === convId ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
      )}
    >
      <Link to="/melo" search={{ c: c.id }} className="min-w-0 flex-1 truncate px-2.5 py-1.5">
        {c.title}
      </Link>
      {convMenu(c)}
    </div>
  );

  const latestAssistantTurnId = [...turns].reverse().find((turn) => turn.role === "assistant")?.id;
  const statusLabel =
    micOn
      ? mode === "thinking"
        ? "Listening · Melo thinking"
        : mode === "speaking"
          ? "Listening · Melo speaking"
          : "Listening"
      : mode === "listening"
        ? "Listening"
        : mode === "thinking"
          ? "Thinking"
          : mode === "speaking"
            ? "Melo speaking"
            : "Talk";

  return (
    <div className="flex h-screen overflow-hidden bg-background text-foreground">
      <video ref={videoRef} muted playsInline className="hidden" />

      {/* LEFT SIDEBAR */}
      <aside className={cn("flex w-72 shrink-0 flex-col border-r border-border bg-card/40 transition-all", !sidebarOpen && "-ml-72", "max-md:absolute max-md:inset-y-0 max-md:z-30 max-md:bg-background")}>
        <div className="flex items-center justify-between px-4 py-4">
          <Link to="/" className="flex items-center gap-2">
            <span className="orb-stage grid size-7 place-items-center" data-mode="idle">
              <span className="orb-swirl orb-swirl-1" />
              <span className="orb-glass" />
            </span>
            <span className="font-display text-base tracking-tight">Melo</span>
          </Link>
          <button onClick={() => setSidebarOpen(false)} className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label="Hide sidebar">
            <PanelLeft className="size-4" />
          </button>
        </div>
        <div className="space-y-2 px-3">
          <button onClick={goNew} className="flex w-full items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm hover:bg-accent">
            <Plus className="size-4" /> New chat
          </button>
          <label className="flex items-center gap-2 rounded-lg bg-muted/50 px-3 py-2 text-sm">
            <Search className="size-4 text-muted-foreground" />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search chats" className="w-full bg-transparent placeholder:text-muted-foreground focus:outline-none" />
          </label>
        </div>

        <nav className="mt-4 flex-1 space-y-5 overflow-y-auto px-3 pb-4">
          {convs.some((c) => c.favorite) && (
            <section>
              <h3 className="mb-1 flex items-center gap-1.5 px-2.5 text-xs font-medium text-muted-foreground"><Star className="size-3" /> Favorites</h3>
              {convs.filter((c) => c.favorite).map((c) => convRow(c))}
            </section>
          )}

          <section>
            <div className="mb-1 flex items-center justify-between px-2.5">
              <h3 className="text-xs font-medium text-muted-foreground">Projects</h3>
              <button
                aria-label="New project"
                className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={async () => {
                  const n = prompt("Project name");
                  if (n?.trim()) {
                    await putProject({ data: { name: n.trim() } });
                    refresh();
                  }
                }}
              >
                <FolderPlus className="size-3.5" />
              </button>
            </div>
            {projects.length === 0 && <p className="px-2.5 text-xs text-muted-foreground/70">Group chats into projects.</p>}
            {projects.map((p) => (
              <div key={p.id}>
                <div className="group flex items-center gap-1 rounded-lg pr-1 text-sm hover:bg-accent/60">
                  <span className="flex min-w-0 flex-1 items-center gap-2 truncate px-2.5 py-1.5">
                    {p.pinned ? <Pin className="size-3.5 shrink-0" /> : <Folder className="size-3.5 shrink-0" />}
                    <span className="truncate">{p.name}</span>
                  </span>
                  <DropdownMenu>
                    <DropdownMenuTrigger className="rounded p-1 opacity-0 hover:bg-accent group-hover:opacity-100 data-[state=open]:opacity-100" aria-label="Project options">
                      <MoreHorizontal className="size-3.5" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        onClick={async () => {
                          const r = await newConv({ data: { projectId: p.id } });
                          refresh();
                          void navigate({ to: "/melo", search: { c: r.id } });
                        }}
                      >
                        New chat in project
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={async () => {
                          const n = prompt("Rename project", p.name);
                          if (n?.trim()) (await putProject({ data: { id: p.id, name: n.trim() } }), refresh());
                        }}
                      >
                        Rename
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={async () => (await putProject({ data: { id: p.id, pinned: !p.pinned } }), refresh())}>
                        {p.pinned ? "Unpin" : "Pin"}
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={async () => (await putProject({ data: { id: p.id, archived: true } }), refresh())}>Archive</DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        className="text-destructive"
                        onClick={async () => {
                          if (confirm("Delete this project? Its chats are kept.")) (await delProject({ data: { id: p.id } }), refresh());
                        }}
                      >
                        Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                {convs.filter((c) => c.project_id === p.id).map((c) => convRow(c, true))}
              </div>
            ))}
          </section>

          <section>
            <h3 className="mb-1 px-2.5 text-xs font-medium text-muted-foreground">Recent</h3>
            {ws.isLoading && <p className="px-2.5 text-xs text-muted-foreground">Loading…</p>}
            {!ws.isLoading && convs.filter((c) => !c.project_id).length === 0 && (
              <p className="px-2.5 text-xs text-muted-foreground/70">Your chats will appear here.</p>
            )}
            {convs.filter((c) => !c.project_id).map((c) => convRow(c))}
          </section>
        </nav>

        <div className="border-t border-border p-3">
          <Link to="/dashboard" className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground">
            <Settings className="size-4" /> Settings
          </Link>
        </div>
      </aside>

      {/* MAIN */}
      <main className="relative flex min-w-0 flex-1 flex-col">
        {!sidebarOpen && (
          <button onClick={() => setSidebarOpen(true)} className="absolute left-3 top-3 z-10 rounded-lg p-2 text-muted-foreground hover:bg-accent" aria-label="Show sidebar">
            <PanelLeft className="size-4" />
          </button>
        )}
        {sharing && !panelOpen && (
            <button onClick={() => setPanelOpen(true)} className="absolute right-3 top-3 z-10 flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-xs" aria-label="Show session panel">
            <span className="size-2 rounded-full bg-primary animate-pulse" /> Watching changes <PanelRightOpen className="size-3.5" />
          </button>
        )}

        <div className="flex-1 overflow-y-auto">
          {turns.length === 0 && !msgs.isLoading ? (
            <div className="mx-auto flex h-full max-w-xl flex-col items-center justify-center px-6 text-center">
              <span className="orb-stage grid size-24 place-items-center" data-mode={mode} data-voice-level={audioLevel}>
                <span className="orb-rim" />
                <span className="orb-swirl orb-swirl-1" />
                <span className="orb-swirl orb-swirl-2" />
                <span className="orb-glass" />
              </span>
              <h1 className="mt-6 font-display text-4xl tracking-tight">Melo</h1>
              <p className="mt-2 text-muted-foreground">Your AI assistant that sees what you see.</p>
              <div className="mt-8 flex max-w-md flex-wrap justify-center gap-2">
                <button
                  onClick={async () => {
                    if (!sharing) await startSharing();
                    if (!micOn) await startMic();
                  }}
                  className="inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground hover:opacity-90"
                >
                  <MonitorUp className="size-4" /> Share screen & talk
                </button>
                <button onClick={() => (micOn ? stopMic() : void startMic())} className="inline-flex items-center gap-2 rounded-xl border border-border px-4 py-2.5 text-sm hover:bg-accent">
                  <Mic className="size-4" /> Talk to Melo
                </button>
                <button onClick={() => textareaRef.current?.focus()} className="inline-flex items-center gap-2 rounded-xl border border-border px-4 py-2.5 text-sm hover:bg-accent">
                  Ask Melo
                </button>
                <button onClick={() => quickAsk("Look at my screen and explain what's on it in simple terms.")} className="inline-flex items-center gap-2 rounded-xl border border-border px-4 py-2.5 text-sm hover:bg-accent">
                  Explain this page
                </button>
                <button onClick={() => quickAsk("Something on my screen isn't working the way I want. Look at it and tell me the single next thing to fix, one step at a time.")} className="inline-flex items-center gap-2 rounded-xl border border-border px-4 py-2.5 text-sm hover:bg-accent">
                  Help me fix something
                </button>
                <button onClick={() => quickAsk("Teach me how to do what's on my screen, one step at a time.")} className="inline-flex items-center gap-2 rounded-xl border border-border px-4 py-2.5 text-sm hover:bg-accent">
                  Teach me
                </button>
                {lastConv && (
                  <button
                    onClick={() => void navigate({ to: "/melo", search: { c: lastConv.id } })}
                    className="inline-flex items-center gap-2 rounded-xl border border-border px-4 py-2.5 text-sm hover:bg-accent"
                  >
                    Continue previous task
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="mx-auto max-w-2xl space-y-6 px-6 py-10" aria-live="polite">
              {turns.map((t) => (
                <div key={t.id} className={t.role === "user" ? "flex justify-end" : "flex gap-3"}>
                  {t.role === "assistant" && (
                    <span className="orb-stage mt-0.5 grid size-6 shrink-0 place-items-center" data-mode={t.id === latestAssistantTurnId ? mode : "idle"} data-voice-level={audioLevel}>
                      <span className="orb-swirl orb-swirl-1" />
                      <span className="orb-glass" />
                    </span>
                  )}
                  <p className={t.role === "user" ? "max-w-[80%] rounded-2xl bg-secondary px-4 py-2.5 text-sm text-secondary-foreground" : "max-w-[85%] leading-relaxed"}>
                    {t.content}
                  </p>
                </div>
              ))}
              {mode === "thinking" && (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" /> Melo is thinking…
                </div>
              )}
            </div>
          )}
        </div>

        {/* COMPOSER */}
        <div className="mx-auto w-full max-w-2xl px-4 pb-5">
          {error && <p className="mb-2 text-center text-sm text-destructive">{error}</p>}
          {interim && <p className="mb-2 truncate text-center text-sm italic text-muted-foreground">“{interim}”</p>}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitText();
            }}
            className="rounded-2xl border border-border bg-card p-2 shadow-lg"
          >
            <textarea
              ref={textareaRef}
              autoFocus
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submitText();
                }
              }}
              rows={2}
              placeholder={sharing ? "Ask about what's on your screen…" : "Ask Melo anything…"}
              className="w-full resize-none bg-transparent px-3 py-2 text-sm placeholder:text-muted-foreground focus:outline-none"
            />
            <div className="flex items-center justify-between gap-2 px-1">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => (sharing ? stopSharing() : void startSharing())}
                  className={cn("inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs", sharing ? "bg-primary/15 text-primary" : "hover:bg-accent text-muted-foreground")}
                >
                  {sharing ? <MonitorX className="size-4" /> : <MonitorUp className="size-4" />}
                  {sharing ? "Stop sharing" : "Share screen"}
                </button>
                <button
                  type="button"
                  onClick={() => (micOn ? stopMic() : void startMic())}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs",
                    micOn ? "bg-primary text-primary-foreground" : "hover:bg-accent text-muted-foreground",
                  )}
                  aria-label={micOn ? "Mute microphone" : "Talk to Melo"}
                >
                  {mode === "thinking" && !micOn ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <span className="orb-stage grid size-5 shrink-0 place-items-center" data-mode={mode} data-voice-level={audioLevel} aria-hidden="true">
                      <span className="orb-rim" />
                      <span className="orb-swirl orb-swirl-1" />
                      <span className="orb-glass" />
                    </span>
                  )}
                  {statusLabel}
                </button>
              </div>
              {mode === "speaking" && (
                <button type="button" onClick={stopSpeaking} aria-label="Stop Melo speaking" className="rounded-lg px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
                  Stop voice
                </button>
              )}
              <button type="submit" disabled={!input.trim()} aria-label="Send" className="grid size-8 place-items-center rounded-lg bg-primary text-primary-foreground disabled:opacity-40">
                <ArrowUp className="size-4" />
              </button>
            </div>
          </form>
          {messageQueued && <p role="status" className="mt-2 text-center text-xs text-muted-foreground">Your message is queued — Melo will answer it next.</p>}
        </div>
      </main>

      {/* RIGHT PANEL */}
      {sharing && panelOpen && (
        <aside className="hidden w-64 shrink-0 flex-col gap-4 border-l border-border bg-card/40 p-4 lg:flex">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="orb-stage grid size-6 shrink-0 place-items-center" data-mode={mode} data-voice-level={audioLevel} aria-hidden="true">
                <span className="orb-rim" />
                <span className="orb-swirl orb-swirl-1" />
                <span className="orb-glass" />
              </span>
              <h2 className="text-sm font-medium">Live session</h2>
            </div>
            <button onClick={() => setPanelOpen(false)} className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label="Hide panel">
              <PanelRightClose className="size-4" />
            </button>
          </div>
          <ul className="space-y-2 text-sm">
            <li className="flex items-center gap-2"><span className="size-2 rounded-full bg-primary animate-pulse" /> Watching for changes</li>
            <li className="flex items-center gap-2"><span className={cn("size-2 rounded-full", micOn ? "bg-primary" : "bg-muted-foreground/40")} /> {micOn ? "Mic active" : "Mic muted"}</li>
            <li className="flex items-center gap-2"><span className={cn("size-2 rounded-full", mode === "speaking" ? "bg-primary animate-pulse" : "bg-muted-foreground/40")} /> {statusLabel}</li>
          </ul>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">Personality</label>
            <select
              value={personality}
              onChange={(e) => {
                setPersonality(e.target.value);
                localStorage.setItem("melo-personality", e.target.value);
              }}
              className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-sm"
            >
              {PERSONALITIES.map((p) => (
                <option key={p.id} value={p.id}>{p.name} — {p.desc}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">Speed</label>
            <div className="grid grid-cols-3 gap-1 rounded-lg border border-border p-1">
              {SPEED_MODES.map((m) => (
                <button
                  key={m.id}
                  title={m.desc}
                  onClick={() => {
                    setSpeed(m.id);
                    localStorage.setItem("melo-speed", m.id);
                  }}
                  className={cn(
                    "rounded-md px-2 py-1 text-xs transition-colors",
                    speed === m.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted",
                  )}
                >
                  {m.name}
                </button>
              ))}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{modeCfgRef.current.desc}</p>
          </div>
          <p className="text-xs text-muted-foreground">
            Frames seen: {stats.captured} · sent to Melo: {stats.sent}{stats.firstMs ? ` · started talking in ${(stats.firstMs / 1000).toFixed(1)}s` : ""}
          </p>
          <button
            onClick={() => {
              stopMic();
              stopSpeaking();
              stopSharing();
            }}
            className="mt-auto rounded-lg border border-destructive/40 px-3 py-2 text-sm text-destructive hover:bg-destructive/10"
          >
            Stop session
          </button>
        </aside>
      )}

      {/* INTERNAL DIAGNOSTICS — only with /melo?debug=1, never shown to normal users */}
      {debug && (
        <aside
          className="fixed bottom-28 left-4 z-40 w-60 rounded-xl border border-border bg-card/95 p-3 text-xs backdrop-blur"
          aria-label="Diagnostics"
        >
          <p className="mb-2 font-medium text-muted-foreground">Diagnostics</p>
          <ul className="space-y-1 text-muted-foreground">
            <li>First text: {metricsRef.current.ttft} ms</li>
            <li>Full reply: {metricsRef.current.total} ms</li>
            <li>Frame capture: {metricsRef.current.captureMs} ms</li>
            <li>Voice fetch: {metricsRef.current.ttsMs} ms</li>
            <li>Speech → text: {metricsRef.current.sttFirstMs} ms</li>
            <li>
              Failed: {metricsRef.current.failed} · cancelled: {metricsRef.current.cancelled}
            </li>
            <li>
              Frames: {stats.captured} · sent: {stats.sent}
            </li>
          </ul>
        </aside>
      )}
    </div>
  );
}
