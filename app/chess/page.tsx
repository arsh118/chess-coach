import React, { useEffect, useMemo, useRef, useState } from "react";
import { Chess } from "chess.js";
import dynamic from "next/dynamic";
import { motion } from "framer-motion";
import { Undo2, Redo2, Moon, Sun, Wand2, Swords, Info, Download } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { toast as sonnerToast } from "sonner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Slider } from "@/components/ui/slider";

// -------------------- ENGINE SOURCE CONFIG --------------------
const ENGINE_LOCAL_PATH = "/stockfish/stockfish.js";
const ENGINE_CDN = "https://cdn.jsdelivr.net/npm/stockfish.wasm@0.10.0/stockfish.js";


// -------------------- DYNAMIC CHESSBOARD (NO SSR) --------------------
const Chessboard = dynamic(() => import("react-chessboard").then((m) => m.Chessboard), { ssr: false });

// Small resilient toast wrapper (won’t crash if Sonner not mounted)
const safeToast = {
  success: (m: string) => (sonnerToast ? sonnerToast.success(m) : console.log("[success]", m)),
  error: (m: string) => (sonnerToast ? sonnerToast.error(m) : console.error("[error]", m)),
  message: (m: string) => (sonnerToast ? sonnerToast.message(m) : console.log("[info]", m)),
};

export default function AdvancedChessCoach() {
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [game, setGame] = useState(() => new Chess());
  const [fen, setFen] = useState("start");
  const [lastMove, setLastMove] = useState<{ from: string; to: string } | null>(null);

  const [engineReady, setEngineReady] = useState(false);
  const [engineDepth, setEngineDepth] = useState(22);
  const [thinking, setThinking] = useState(false);
  const [orientation, setOrientation] = useState<"white" | "black">("white");

  const [analysis, setAnalysis] = useState<{
    evalCp: number;
    bestMove: string | null;
    pv: string[];
    top3: Array<{ rank: number; pv: string[]; evalCp: number }>;
    info: string;
    scoreType?: "cp" | "mate";
    scoreRaw?: number;
  }>({ evalCp: 0, bestMove: null, pv: [], top3: [], info: "Welcome!" });

  const [historyWithEval, setHistoryWithEval] = useState<Array<{ san: string; fen: string; eval: number | null }>>([]);

  const undoStack = useRef<string[]>([]);
  const redoStack = useRef<string[]>([]);
  const engineRef = useRef<Worker | null>(null);
  const engineIdRef = useRef(0);
  const explainRef = useRef("");
  const healthRef = useRef({ lastInfoDepth: 0, lastPVLen: 0, sawUciOk: false, sawReadyOk: false });

  // -------------- THEME --------------
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("dark", theme === "dark");
    }
  }, [theme]);

  // -------------- ENGINE LOADER --------------
  useEffect(() => {
    if (typeof window === "undefined" || typeof Worker === "undefined") return;

    let disposed = false;

    const setUpHandlers = (w: Worker, myId: number) => {
      const send = (cmd: string) => {
        try {
          if (engineRef.current && engineIdRef.current === myId) engineRef.current.postMessage(cmd);
        } catch {}
      };

      w.onmessage = (e: MessageEvent) => {
        if (engineIdRef.current !== myId) return;
        const raw = e.data;
        const line = typeof raw === "string" ? raw : raw?.data || "";

        if (!line || typeof line !== "string") return;

        if (line.includes("uciok")) {
          healthRef.current.sawUciOk = true;
        }
        if (line.includes("readyok")) {
          healthRef.current.sawReadyOk = true;
          if (healthRef.current.sawUciOk && !engineReady) setEngineReady(true);
        }

        if (line.startsWith("info ")) {
          const parsed = parseInfo(line);
          if (parsed) {
            setAnalysis((prev) => ({ ...prev, ...parsed }));
            if (parsed.depth) healthRef.current.lastInfoDepth = parsed.depth as number;
            if (Array.isArray(parsed.pv)) healthRef.current.lastPVLen = parsed.pv.length;
          }
        }

        if (line.startsWith("bestmove")) {
          const parts = line.split(/\s+/);
          const best = parts[1] || null;
          setAnalysis((prev) => ({ ...prev, bestMove: best }));
          setThinking(false);
        }
      };

      // Proper UCI handshake
      send("uci");
      // wait for uciok, then isready
      const waitUciOk = setTimeout(() => {
        if (!healthRef.current.sawUciOk) {
          safeToast.message(
            "Engine: still initializing… If it stalls, self-host /public/stockfish/stockfish.js for best reliability."
          );
        }
      }, 2500);

      const kickIsReady = setInterval(() => {
        if (engineIdRef.current !== myId) return clearInterval(kickIsReady as unknown as number);
        if (healthRef.current.sawUciOk) {
          send("isready");
        }
        if (healthRef.current.sawUciOk && healthRef.current.sawReadyOk) {
          clearInterval(kickIsReady as unknown as number);
          send("ucinewgame");
        }
      }, 500);

      return () => {
        clearTimeout(waitUciOk);
        clearInterval(kickIsReady as unknown as number);
      };
    };

    const createLocalClassicWorker = (): Worker | null => {
      try {
        // IMPORTANT: classic (not module) worker
        const url = new URL(ENGINE_LOCAL_PATH, window.location.origin);
        return new Worker(url, { name: "stockfish-local", type: "classic" });
      } catch {
        return null;
      }
    };

    const createCdnBlobImportScripts = (): Worker | null => {
      try {
        const code =
          `self.Module = self.Module || {};\n` +
          `try { importScripts("${ENGINE_CDN}"); } catch (e) { postMessage("__worker_error__ importScripts:"+e.message); }\n`;
        const blob = new Blob([code], { type: "application/javascript" });
        const w = new Worker(URL.createObjectURL(blob), { name: "stockfish-cdn-importscripts" });
        return w;
      } catch {
        return null;
      }
    };

    const createInlineFetchedBlob = async (): Promise<Worker | null> => {
      try {
        const res = await fetch(ENGINE_CDN, { mode: "cors" });
        if (!res.ok) throw new Error(`Fetch failed: ${res.status}`);
        const js = await res.text();
        // Build a same-origin blob to dodge COEP/COOP cross-origin script rules
        const blob = new Blob([js], { type: "application/javascript" });
        const w = new Worker(URL.createObjectURL(blob), { name: "stockfish-inline-fetched", type: "classic" });
        return w;
      } catch {
        return null;
      }
    };

    (async () => {
      // Strategy chain
      let worker: Worker | null = null;

      worker = createLocalClassicWorker();
      if (!worker) worker = createCdnBlobImportScripts();
      if (!worker) worker = await createInlineFetchedBlob();

      if (!worker) {
        if (!disposed) {
          safeToast.error(
            "Failed to create Stockfish worker. Tip: place classic stockfish.js under /public/stockfish/ and retry."
          );
        }
        return;
      }

      if (disposed) {
        try {
          worker.terminate();
        } catch {}
        return;
      }

      engineRef.current = worker;
      const myId = ++engineIdRef.current;
      const teardown = setUpHandlers(worker, myId);

      // Health hard timeout
      const hardTimeout = setTimeout(() => {
        if (!engineReady && engineIdRef.current === myId) {
          safeToast.error(
            "Engine seems blocked by sandbox/CORS. Self-host /public/stockfish/stockfish.js or relax worker restrictions."
          );
        }
      }, 8000);

      // cleanup on unmount
      return () => {
        clearTimeout(hardTimeout);
        teardown?.();
      };
    })();

    return () => {
      disposed = true;
      try {
        engineRef.current?.terminate();
      } catch {}
      engineRef.current = null;
    };
  }, [engineReady]);

  // -------------- INFO LINE PARSER --------------
  function parseInfo(line: string) {
    try {
      const tokens = line.trim().split(/\s+/);
      const obj: any = {};
      const ixDepth = tokens.indexOf("depth");
      const ixScore = tokens.indexOf("score");
      const ixPV = tokens.indexOf("pv");
      const ixMulti = tokens.indexOf("multipv");

      if (ixDepth !== -1) obj.depth = Number(tokens[ixDepth + 1]);
      if (ixScore !== -1) {
        const t = tokens[ixScore + 1]; // cp | mate
        const v = Number(tokens[ixScore + 2]);
        obj.scoreType = t;
        obj.scoreRaw = v;
        if (t === "cp") obj.evalCp = v;
        else obj.evalCp = v > 0 ? 100000 : -100000;
      }
      if (ixPV !== -1) {
        obj.pv = tokens.slice(ixPV + 1);
      }
      if (ixMulti !== -1) obj.multipv = Number(tokens[ixMulti + 1]);

      if (obj.multipv && obj.pv?.length) {
        setAnalysis((prev) => {
          const curr = { ...prev };
          const entry = { rank: obj.multipv, pv: obj.pv, evalCp: obj.evalCp ?? 0 };
          const top = Array.isArray(curr.top3) ? [...curr.top3] : [];
          const i = top.findIndex((t) => t.rank === entry.rank);
          if (i >= 0) top[i] = entry;
          else top.push(entry);
          curr.top3 = top.sort((a, b) => a.rank - b.rank).slice(0, 3);
          if (!curr.bestMove && entry.rank === 1 && entry.pv?.[0]) curr.bestMove = entry.pv[0];
          return curr;
        });
      }
      return obj;
    } catch {
      return null;
    }
  }

  // -------------- ANALYSIS --------------
  const analyzePosition = async (fenStr: string, opts: { depth?: number; multiPV?: number } = {}) => {
    const depth = opts.depth ?? engineDepth;
    const multiPV = opts.multiPV ?? 3;

    if (!engineRef.current || !engineReady) {
      safeToast.error("Engine not ready yet.");
      return;
    }

    setThinking(true);
    setAnalysis({ evalCp: 0, bestMove: null, pv: [], top3: [], info: "Analyzing..." });

    const send = (cmd: string) => {
      try {
        engineRef.current?.postMessage(cmd);
      } catch {}
    };

    send(`setoption name MultiPV value ${multiPV}`);
    send(`position fen ${fenStr}`);
    send("isready");
    // Do a quick ready-wait loop without blocking UI
    setTimeout(() => {
      send(`go depth ${depth}`);
    }, 0);
  };

  // -------------- EXPLANATION --------------
  const uciToSANSafe = (baseGame: Chess, uci: string | null | undefined) => {
    if (!uci) return "";
    try {
      const g = new Chess(baseGame.fen());
      const move = { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] as any };
      const res = g.move(move as any);
      return (res as any)?.san || uci;
    } catch {
      return uci;
    }
  };

  const buildExplanation = (pv: string[] | undefined, evalCp?: number) => {
    const seq = pv && pv.length ? pv : analysis?.top3?.[0]?.pv || (analysis.bestMove ? [analysis.bestMove] : []);
    if (!seq || !seq.length) return "Engine is thinking...";
    const moveSan = uciToSANSafe(game, seq[0]);
    const centi = typeof evalCp === "number" ? evalCp : analysis?.evalCp ?? 0;

    let advantage =
      centi === 100000
        ? "forced mate for you"
        : centi === -100000
        ? "forced mate for opponent"
        : centi > 120
        ? "clear advantage"
        : centi > 40
        ? "small edge"
        : centi > -40
        ? "roughly equal"
        : centi > -120
        ? "slightly worse"
        : "under pressure";

    return `Play ${moveSan}. Position evaluation suggests ${advantage}. Follow the PV to convert.`;
  };

  // Update commentary & last history eval when bestMove arrives
  useEffect(() => {
    if (analysis?.bestMove) {
      const exp = buildExplanation(analysis.top3?.[0]?.pv, analysis.evalCp);
      explainRef.current = exp;
      setHistoryWithEval((prev) => {
        if (!prev.length) return prev;
        const last = [...prev];
        last[last.length - 1] = { ...last[last.length - 1], eval: analysis.evalCp };
        return last;
      });
    }
  }, [analysis?.bestMove]);

  // -------------- BOARD INTERACTION --------------
  const onDrop = (sourceSquare: string, targetSquare: string) => {
    const g = new Chess(game.fen());
    const result = g.move({ from: sourceSquare, to: targetSquare, promotion: "q" } as any);
    if (!result) return false;

    const newFen = g.fen();
    undoStack.current.push(game.fen());
    redoStack.current = [];
    setGame(g);
    setFen(newFen);
    setLastMove({ from: sourceSquare, to: targetSquare });
    setHistoryWithEval((prev) => [...prev, { san: (result as any).san, fen: newFen, eval: null }]);
    analyzePosition(newFen, { depth: engineDepth, multiPV: 3 });
    return true;
    };

  const undo = () => {
    if (!undoStack.current.length) return;
    const prevFen = undoStack.current.pop()!;
    redoStack.current.push(game.fen());
    const g = new Chess(prevFen);
    setGame(g);
    setFen(g.fen());
    setLastMove(null);
    setHistoryWithEval((h) => h.slice(0, -1));
    analyzePosition(g.fen(), { depth: engineDepth, multiPV: 3 });
  };

  const redo = () => {
    if (!redoStack.current.length) return;
    const nextFen = redoStack.current.pop()!;
    undoStack.current.push(game.fen());
    const g = new Chess(nextFen);
    setGame(g);
    setFen(g.fen());
    setLastMove(null);
    analyzePosition(g.fen(), { depth: engineDepth, multiPV: 3 });
  };

  const reset = () => {
    const g = new Chess();
    undoStack.current = [];
    redoStack.current = [];
    setGame(g);
    setFen(g.fen());
    setLastMove(null);
    setHistoryWithEval([]);
    analyzePosition(g.fen(), { depth: engineDepth, multiPV: 3 });
  };

  const exportPGN = () => {
    try {
      const pgn = game.pgn();
      const blob = new Blob([pgn], { type: "application/x-chess-pgn" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `coach_game_${Date.now()}.pgn`;
      a.click();
      URL.revokeObjectURL(url);
      safeToast.success("PGN exported");
    } catch {
      safeToast.error("Failed to export PGN");
    }
  };

  // -------------- EVAL BAR --------------
  const evalScore = useMemo(() => {
    const cp = analysis?.evalCp ?? 0;
    const clamp = Math.max(-1000, Math.min(1000, cp));
    return (clamp + 1000) / 2000; // 0..1
  }, [analysis?.evalCp]);

  const hintTop3 = (analysis?.top3 || []).map((t) => ({
    rank: t.rank,
    move: t.pv?.[0],
    san: t.pv?.[0] ? uciToSANSafe(game, t.pv[0]) : "...",
    pv: t.pv?.slice(0, 8)?.map((m) => uciToSANSafe(game, m)) || [],
    eval: t.evalCp,
  }));

  // -------------- FIRST ANALYSIS --------------
  useEffect(() => {
    // Wait a tick so worker can finish handshake
    const id = setTimeout(() => {
      analyzePosition(game.fen(), { depth: engineDepth, multiPV: 3 });
    }, 300);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // -------------- STYLES --------------
  const boardStyle = {
    borderRadius: "1rem",
    boxShadow: theme === "dark" ? "0 10px 30px rgba(0,0,0,0.6)" : "0 10px 30px rgba(0,0,0,0.2)",
  } as React.CSSProperties;

  const customBoardTheme =
    theme === "dark"
      ? { lightSquareStyle: { backgroundColor: "#b8c0ff" }, darkSquareStyle: { backgroundColor: "#333a73" } }
      : { lightSquareStyle: { backgroundColor: "#eaeaff" }, darkSquareStyle: { backgroundColor: "#6b76d5" } };

  const lastSquares =
    lastMove != null
      ? {
          [lastMove.from]: { background: "rgba(255, 217, 0, 0.6)" },
          [lastMove.to]: { background: "rgba(144, 238, 144, 0.6)" },
        }
      : {};

  return (
    <TooltipProvider>
      <div className="min-h-screen w-full bg-gradient-to-b from-background to-background/70 p-4 md:p-6">
        <div className="mx-auto max-w-7xl grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Left: Board & controls */}
          <div className="lg:col-span-2 space-y-4">
            <div className="flex items-center justify-between">
              <div className="text-xl md:text-2xl font-semibold">Advanced AI Chess Coach</div>
              <div className="flex items-center gap-2">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="secondary"
                      size="icon"
                      onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
                      className="rounded-2xl"
                    >
                      {theme === "dark" ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Theme</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="secondary"
                      onClick={() => setOrientation((o) => (o === "white" ? "black" : "white"))}
                      className="rounded-2xl gap-2"
                    >
                      <Swords className="h-4 w-4" /> Flip Board
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Switch your viewing side</TooltipContent>
                </Tooltip>
              </div>
            </div>

            <Card className="rounded-2xl">
              <CardContent className="p-3 md:p-4">
                <div className="grid grid-cols-1 md:grid-cols-[auto_280px] gap-4">
                  <div className="flex flex-col gap-3">
                    <div className="relative">
                      <Chessboard
                        id="coach-board"
                        position={fen}
                        onPieceDrop={onDrop}
                        boardOrientation={orientation}
                        customBoardStyle={boardStyle}
                        customDarkSquareStyle={customBoardTheme.darkSquareStyle}
                        customLightSquareStyle={customBoardTheme.lightSquareStyle}
                        customSquareStyles={lastSquares}
                        animationDuration={200}
                        arePiecesDraggable={true}
                        showBoardNotation={true}
                      />
                      {/* Eval bar */}
                      <div className="absolute top-0 -left-5 h-full w-3 rounded-lg overflow-hidden bg-muted/40 hidden md:block">
                        <div
                          className="w-full transition-all"
                          style={{
                            height: `${evalScore * 100}%`,
                            background: "linear-gradient(to top, #3b82f6, #a855f7)",
                          }}
                        />
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button variant="secondary" onClick={undo} className="rounded-2xl gap-2">
                            <Undo2 className="h-4 w-4" />
                            Undo
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>Step back one move</TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button variant="secondary" onClick={redo} className="rounded-2xl gap-2">
                            <Redo2 className="h-4 w-4" />
                            Redo
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>Step forward</TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button variant="secondary" onClick={reset} className="rounded-2xl gap-2">
                            <Wand2 className="h-4 w-4" />
                            Reset
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>Start a new game</TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button variant="secondary" onClick={exportPGN} className="rounded-2xl gap-2">
                            <Download className="h-4 w-4" />
                            Export PGN
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>Download current PGN</TooltipContent>
                      </Tooltip>
                    </div>

                    <Card className="rounded-2xl">
                      <CardContent className="p-3">
                        <div className="flex items-center justify-between">
                          <div className="font-medium flex items-center gap-2">
                            <Info className="h-4 w-4" />
                            Engine
                          </div>
                          <div className="text-sm opacity-70">{engineReady ? "Ready" : "Loading..."}</div>
                        </div>
                        <div className="mt-3">
                          <div className="text-sm mb-1">Depth: {engineDepth}</div>
                          <Slider value={[engineDepth]} min={8} max={30} step={1} onValueChange={(v) => setEngineDepth(v[0])} />
                          <div className="text-xs opacity-70 mt-2">
                            Higher depth = stronger (slower). After every move, the engine analyzes automatically.
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  </div>

                  {/* Right column: Coach, Hints, History */}
                  <div className="space-y-3">
                    <Card className="rounded-2xl">
                      <CardContent className="p-3 space-y-2">
                        <div className="flex items-center justify-between">
                          <div className="font-semibold">Coach Suggestions</div>
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => analyzePosition(game.fen(), { depth: engineDepth, multiPV: 3 })}
                          >
                            Re-analyze
                          </Button>
                        </div>
                        <div className="text-sm opacity-80">
                          Side to move: <span className="font-medium">{game.turn() === "w" ? "White" : "Black"}</span>
                        </div>
                        <div className="text-sm">
                          Best move:{" "}
                          <span className="font-semibold">
                            {analysis?.bestMove ? uciToSANSafe(game, analysis.bestMove) : thinking ? "(thinking...)" : "-"}
                          </span>
                        </div>
                        <div className="text-xs opacity-70">
                          Eval:{" "}
                          {analysis?.scoreType === "mate"
                            ? `#${analysis?.scoreRaw ?? ""}`
                            : (analysis?.evalCp ?? 0) >= 99000
                            ? "#"
                            : ((analysis?.evalCp ?? 0) / 100).toFixed(2)}
                        </div>
                        <div className="text-sm mt-2 p-2 rounded-xl bg-muted/50">
                          {explainRef.current || "Make a move to start the analysis."}
                        </div>

                        <div className="flex items-center justify-between mt-2">
                          <div className="font-medium">Hint</div>
                          <Button size="sm" onClick={() => analyzePosition(game.fen(), { depth: engineDepth, multiPV: 3 })}>
                            Top 3
                          </Button>
                        </div>
                        <div className="space-y-2">
                          {hintTop3.length ? (
                            hintTop3.map((h) => (
                              <div key={h.rank} className="p-2 rounded-xl bg-background/60 border">
                                <div className="text-sm font-semibold">
                                  #{h.rank}: {h.san}
                                </div>
                                <div className="text-xs opacity-80">PV: {h.pv.join(" ")}</div>
                                <div className="text-xs opacity-60">
                                  Eval: {h.eval >= 99000 ? "Mate in sight" : (h.eval / 100).toFixed(2)}
                                </div>
                              </div>
                            ))
                          ) : (
                            <div className="text-xs opacity-60">Press Top 3 to see hints.</div>
                          )}
                        </div>
                      </CardContent>
                    </Card>

                    <Tabs defaultValue="history" className="w-full">
                      <TabsList className="grid grid-cols-2 rounded-2xl">
                        <TabsTrigger value="history">History</TabsTrigger>
                        <TabsTrigger value="diagnostics">Diagnostics</TabsTrigger>
                      </TabsList>
                      <TabsContent value="history">
                        <Card className="rounded-2xl">
                          <CardContent className="p-0">
                            <ScrollArea className="h-64 p-3">
                              <ol className="text-sm space-y-2">
                                {historyWithEval.map((h, idx) => (
                                  <li key={idx} className="flex items-center justify-between gap-2">
                                    <span className="font-medium">{idx + 1}.</span>
                                    <span className="flex-1">{h.san}</span>
                                    <span className="text-xs opacity-70">
                                      {h.eval === null ? "..." : h.eval >= 99000 ? "#" : (h.eval / 100).toFixed(2)}
                                    </span>
                                  </li>
                                ))}
                                {!historyWithEval.length && (
                                  <div className="text-xs opacity-60">No moves yet. Drag a piece to start.</div>
                                )}
                              </ol>
                            </ScrollArea>
                          </CardContent>
                        </Card>
                      </TabsContent>
                      <TabsContent value="diagnostics">
                        <Card className="rounded-2xl">
                          <CardContent className="p-3 space-y-3 text-sm">
                            <div className="font-medium">Engine Self-Check</div>
                            <ul className="list-disc pl-5 space-y-1">
                              <li>
                                Worker created: <b>{engineRef.current ? "yes" : "no"}</b>
                              </li>
                              <li>
                                uciok received: <b>{healthRef.current.sawUciOk ? "yes" : "no"}</b>
                              </li>
                              <li>
                                readyok received: <b>{healthRef.current.sawReadyOk ? "yes" : "no"}</b>
                              </li>
                              <li>
                                Latest info depth: <b>{healthRef.current.lastInfoDepth}</b>
                              </li>
                              <li>
                                Latest PV length: <b>{healthRef.current.lastPVLen}</b>
                              </li>
                              <li>
                                Ready flag: <b>{engineReady ? "true" : "false"}</b>
                              </li>
                            </ul>
                            <div className="text-xs opacity-70">
                              If these stay zero/false, self-host the engine under <code>/public/stockfish/stockfish.js</code> (classic
                              script) or check sandbox worker/CORS rules.
                            </div>
                          </CardContent>
                        </Card>
                      </TabsContent>
                    </Tabs>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Right-wide column: Strategy panel */}
          <div className="space-y-4">
            <Card className="rounded-2xl">
              <CardContent className="p-4 space-y-3">
                <div className="text-lg font-semibold">Move Explanation</div>
                <div className="text-sm leading-6 opacity-90 min-h-[4rem]">
                  {explainRef.current || "Coach commentary will appear here with threats, traps & ideas."}
                </div>
                <div className="text-xs opacity-70">(Only you can see this.)</div>
              </CardContent>
            </Card>

            <Card className="rounded-2xl">
              <CardContent className="p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="text-lg font-semibold">Quick Actions</div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Button variant="outline" onClick={() => analyzePosition(game.fen(), { depth: engineDepth, multiPV: 1 })}>
                    Suggest Best
                  </Button>
                  <Button variant="outline" onClick={() => analyzePosition(game.fen(), { depth: engineDepth, multiPV: 3 })}>
                    Hint (Top 3)
                  </Button>
                  <Button variant="outline" onClick={exportPGN}>Export PGN</Button>
                  <Button
                    variant="outline"
                    onClick={() => navigator.clipboard.writeText(game.pgn()).then(() => safeToast.success("PGN copied"))}
                  >
                    Copy PGN
                  </Button>
                </div>
              </CardContent>
            </Card>

            <Card className="rounded-2xl">
              <CardContent className="p-4 space-y-2">
                <div className="text-lg font-semibold">Status</div>
                <div className="text-sm opacity-80">Engine: {engineReady ? `Ready (depth up to ${engineDepth})` : "Loading..."}</div>
                <div className="text-sm opacity-80">Thinking: {thinking ? "Yes" : "No"}</div>
                <div className="text-sm opacity-80">
                  FEN: <span className="font-mono break-all">{game.fen()}</span>
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}
