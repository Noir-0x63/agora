import React, { useEffect, useRef, useState } from "react";
import { Play, Pause, RotateCcw, Coffee, BookOpen, Settings2 } from "lucide-react";
import type * as Y from "yjs";
import { sounds } from "../study/sounds";
import { useToast } from "./ToastProvider";

interface PomodoroTimerProps {
  pomodoroMap: Y.Map<any>;
  isLeader: boolean;
}

export const PomodoroTimer: React.FC<PomodoroTimerProps> = ({ pomodoroMap, isLeader }) => {
  const { toast } = useToast();
  const [configOpen, setConfigOpen] = useState(false);
  const [state, setState] = useState<{
    status: "work" | "break" | "paused";
    mode: "work" | "break";
    endsAtUtc: number | null;
    remainingSec: number;
    workMin: number;
    breakMin: number;
    autoSwitch: boolean;
  }>({
    status: "paused",
    mode: "work",
    endsAtUtc: null,
    remainingSec: 25 * 60,
    workMin: 25,
    breakMin: 5,
    autoSwitch: true,
  });

  const [displaySec, setDisplaySec] = useState(25 * 60);
  const finishedEndRef = useRef<number | null>(null);

  useEffect(() => {
    const syncFromMap = () => {
      const workMin = Number(pomodoroMap.get("workMin") || 25);
      const breakMin = Number(pomodoroMap.get("breakMin") || 5);
      const mode = (pomodoroMap.get("mode") as "work" | "break") || "work";
      const status = (pomodoroMap.get("status") as "work" | "break" | "paused") || "paused";
      const endsAtUtc = (pomodoroMap.get("endsAtUtc") as number | null) ?? null;
      const defaultSec = (mode === "work" ? workMin : breakMin) * 60;
      const remainingSec = Number(pomodoroMap.get("remainingSec") ?? defaultSec);
      const autoSwitch = pomodoroMap.get("autoSwitch") !== false;
      setState({ status, mode, endsAtUtc, remainingSec, workMin, breakMin, autoSwitch });
    };

    syncFromMap();
    pomodoroMap.observe(syncFromMap);
    return () => pomodoroMap.unobserve(syncFromMap);
  }, [pomodoroMap]);

  useEffect(() => {
    const updateTick = () => {
      if (state.status !== "paused" && state.endsAtUtc) {
        const left = Math.max(0, Math.ceil((state.endsAtUtc - Date.now()) / 1000));
        setDisplaySec(left);

        if (left === 0 && finishedEndRef.current !== state.endsAtUtc) {
          finishedEndRef.current = state.endsAtUtc;
          sounds.pomodoroComplete();
          const msg =
            state.mode === "work"
              ? "Sesión de estudio completada. ¡Toma un descanso!"
              : "Descanso terminado. ¡De vuelta al estudio!";
          toast(msg, "success");

          if ("Notification" in window && Notification.permission === "granted") {
            new Notification("Agora — Pomodoro", { body: msg });
          }

          // Solo un cliente (líder determinista) muta el Y.Map para evitar doble cambio de fase
          if (isLeader) {
            const nextMode: "work" | "break" = state.mode === "work" ? "break" : "work";
            const nextSec = (nextMode === "work" ? state.workMin : state.breakMin) * 60;
            pomodoroMap.doc?.transact(() => {
              pomodoroMap.set("mode", nextMode);
              pomodoroMap.set("remainingSec", nextSec);
              if (state.autoSwitch) {
                pomodoroMap.set("status", nextMode);
                pomodoroMap.set("endsAtUtc", Date.now() + nextSec * 1000);
              } else {
                pomodoroMap.set("status", "paused");
                pomodoroMap.set("endsAtUtc", null);
              }
            });
          }
        }
      } else {
        setDisplaySec(state.remainingSec);
      }
    };
    updateTick();
    const id = window.setInterval(updateTick, 500);
    return () => window.clearInterval(id);
  }, [state, pomodoroMap, toast, isLeader]);

  const togglePlay = () => {
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
    if (state.status === "paused") {
      const fallback = (state.mode === "work" ? state.workMin : state.breakMin) * 60;
      const sec = state.remainingSec > 0 ? state.remainingSec : fallback;
      pomodoroMap.doc?.transact(() => {
        pomodoroMap.set("status", state.mode);
        pomodoroMap.set("endsAtUtc", Date.now() + sec * 1000);
      });
    } else {
      const left = state.endsAtUtc
        ? Math.max(0, Math.ceil((state.endsAtUtc - Date.now()) / 1000))
        : state.remainingSec;
      pomodoroMap.doc?.transact(() => {
        pomodoroMap.set("status", "paused");
        pomodoroMap.set("endsAtUtc", null);
        pomodoroMap.set("remainingSec", left);
      });
    }
  };

  const resetTimer = (nextMode: "work" | "break", customWork?: number, customBreak?: number) => {
    const wMin = customWork ?? state.workMin;
    const bMin = customBreak ?? state.breakMin;
    const sec = (nextMode === "work" ? wMin : bMin) * 60;
    pomodoroMap.doc?.transact(() => {
      pomodoroMap.set("workMin", wMin);
      pomodoroMap.set("breakMin", bMin);
      pomodoroMap.set("mode", nextMode);
      pomodoroMap.set("status", "paused");
      pomodoroMap.set("endsAtUtc", null);
      pomodoroMap.set("remainingSec", sec);
    });
  };

  const mm = String(Math.floor(displaySec / 60)).padStart(2, "0");
  const ss = String(displaySec % 60).padStart(2, "0");

  return (
    <div style={{ position: "relative" }}>
      <div className="pomodoro-widget">
        <span
          style={{
            color: state.mode === "work" ? "var(--accent)" : "var(--success)",
            display: "inline-flex",
          }}
          title={state.mode === "work" ? "Estudio" : "Descanso"}
        >
          {state.mode === "work" ? <BookOpen size={13} /> : <Coffee size={13} />}
        </span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 13, fontWeight: 600 }}>
          {mm}:{ss}
        </span>
        <button
          className="btn btn-icon btn-ghost"
          style={{ padding: 4 }}
          onClick={togglePlay}
          title={state.status === "paused" ? "Iniciar" : "Pausar"}
        >
          {state.status === "paused" ? <Play size={13} /> : <Pause size={13} />}
        </button>
        <button
          className="btn btn-icon btn-ghost"
          style={{ padding: 4 }}
          onClick={() => resetTimer(state.mode)}
          title="Reiniciar"
        >
          <RotateCcw size={13} />
        </button>
        <button
          className={`btn btn-icon btn-ghost ${configOpen ? "btn-active" : ""}`}
          style={{ padding: 4 }}
          onClick={() => setConfigOpen((v) => !v)}
          title="Configurar Pomodoro"
        >
          <Settings2 size={13} />
        </button>
      </div>

      {configOpen && (
        <div
          className="glass-panel popover-panel"
          style={{ top: "calc(100% + 8px)", right: 0, width: 240 }}
        >
          <div style={{ fontSize: 12, color: "var(--text-secondary)", marginBottom: 8 }}>
            Presets rápidos
          </div>
          <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
            <button
              className="btn"
              style={{ flex: 1, fontSize: 12 }}
              onClick={() => {
                resetTimer("work", 25, 5);
                setConfigOpen(false);
              }}
            >
              25 / 5
            </button>
            <button
              className="btn"
              style={{ flex: 1, fontSize: 12 }}
              onClick={() => {
                resetTimer("work", 50, 10);
                setConfigOpen(false);
              }}
            >
              50 / 10
            </button>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 10 }}>
            <label style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
              Estudio (min)
              <input
                type="number"
                min={1}
                max={120}
                className="input"
                style={{ marginTop: 4, padding: "5px 8px" }}
                value={state.workMin}
                onChange={(e) =>
                  resetTimer(state.mode, Math.max(1, Number(e.target.value)), state.breakMin)
                }
              />
            </label>
            <label style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
              Descanso (min)
              <input
                type="number"
                min={1}
                max={60}
                className="input"
                style={{ marginTop: 4, padding: "5px 8px" }}
                value={state.breakMin}
                onChange={(e) =>
                  resetTimer(state.mode, state.workMin, Math.max(1, Number(e.target.value)))
                }
              />
            </label>
          </div>

          <label
            style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}
          >
            <input
              type="checkbox"
              checked={state.autoSwitch}
              onChange={(e) => pomodoroMap.set("autoSwitch", e.target.checked)}
            />
            Cambiar automáticamente al terminar
          </label>
        </div>
      )}
    </div>
  );
};
