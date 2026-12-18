import React, { useEffect, useState } from "react";
import {
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  Headphones,
  VolumeX,
  SlidersHorizontal,
  Radio,
} from "lucide-react";
import type { PeerConnStatus, PeerVoiceInfo } from "../study/webrtc";

interface VoiceBarProps {
  inVoice: boolean;
  muted: boolean;
  deafened: boolean;
  pttMode: boolean;
  autoplayBlocked: boolean;
  myUserId: string;
  peers: PeerVoiceInfo[];
  speakingIds: Set<string>;
  connStatuses: Map<string, PeerConnStatus>;
  onJoinVoice: (inputDeviceId?: string) => void;
  onLeaveVoice: () => void;
  onToggleMute: () => void;
  onToggleDeafen: () => void;
  onTogglePtt: () => void;
  onSwitchInput: (deviceId: string) => void;
  onSwitchOutput: (deviceId: string) => void;
  onPeerVolume: (peerId: string, vol: number) => void;
  onResumeAudio: () => void;
}

export const VoiceBar: React.FC<VoiceBarProps> = ({
  inVoice,
  muted,
  deafened,
  pttMode,
  autoplayBlocked,
  myUserId,
  peers,
  speakingIds,
  connStatuses,
  onJoinVoice,
  onLeaveVoice,
  onToggleMute,
  onToggleDeafen,
  onTogglePtt,
  onSwitchInput,
  onSwitchOutput,
  onPeerVolume,
  onResumeAudio,
}) => {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);
  const [selectedInput, setSelectedInput] = useState("");
  const [selectedOutput, setSelectedOutput] = useState("");
  const [volumes, setVolumes] = useState<Record<string, number>>({});

  const voicePeers = peers.filter((p) => p.inVoice);

  const loadDevices = async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setInputs(devices.filter((d) => d.kind === "audioinput"));
      setOutputs(devices.filter((d) => d.kind === "audiooutput"));
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (settingsOpen) loadDevices();
  }, [settingsOpen, inVoice]);

  const statusDotColor = (userId: string) => {
    if (userId === myUserId) return "var(--success)";
    const st = connStatuses.get(userId);
    if (st === "connected") return "var(--success)";
    if (st === "failed") return "var(--danger)";
    return "var(--warning)";
  };

  if (!inVoice) {
    return null;
  }

  return (
    <div className="voice-bar-anchor">
      {settingsOpen && inVoice && (
        <div
          className="glass-panel popover-panel"
          style={{ bottom: "calc(100% + 10px)", left: 0, width: 280 }}
        >
          <strong style={{ fontSize: 12.5, display: "block", marginBottom: 10 }}>
            Ajustes de voz P2P
          </strong>

          <label
            style={{
              display: "block",
              marginBottom: 10,
              fontSize: 11.5,
              color: "var(--text-secondary)",
            }}
          >
            Micrófono
            <select
              className="input"
              style={{ marginTop: 4, padding: "6px 8px", fontSize: 12 }}
              value={selectedInput}
              onChange={(e) => {
                setSelectedInput(e.target.value);
                onSwitchInput(e.target.value);
              }}
            >
              <option value="">Predeterminado</option>
              {inputs.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || `Micrófono ${d.deviceId.slice(0, 6)}`}
                </option>
              ))}
            </select>
          </label>

          {outputs.length > 0 && (
            <label
              style={{
                display: "block",
                marginBottom: 12,
                fontSize: 11.5,
                color: "var(--text-secondary)",
              }}
            >
              Salida de audio
              <select
                className="input"
                style={{ marginTop: 4, padding: "6px 8px", fontSize: 12 }}
                value={selectedOutput}
                onChange={(e) => {
                  setSelectedOutput(e.target.value);
                  onSwitchOutput(e.target.value);
                }}
              >
                <option value="">Predeterminada</option>
                {outputs.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Salida ${d.deviceId.slice(0, 6)}`}
                  </option>
                ))}
              </select>
            </label>
          )}

          {voicePeers.filter((p) => p.userId !== myUserId).length > 0 && (
            <div>
              <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                Volumen individual
              </span>
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 6 }}>
                {voicePeers
                  .filter((p) => p.userId !== myUserId)
                  .map((p) => (
                    <div key={p.userId} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ fontSize: 12, minWidth: 72 }}>{p.username}</span>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={volumes[p.userId] ?? 1}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setVolumes((prev) => ({ ...prev, [p.userId]: v }));
                          onPeerVolume(p.userId, v);
                        }}
                        style={{ flex: 1 }}
                      />
                    </div>
                  ))}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="glass-panel floating-voice toolbar-autohide">
        {!inVoice ? (
          <button
            className="btn btn-primary"
            onClick={() => onJoinVoice(selectedInput || undefined)}
          >
            <Phone size={14} /> Unirse a voz
          </button>
        ) : (
          <>
            <button
              className={`btn btn-icon ${muted ? "btn-danger" : "btn-active"}`}
              onClick={onToggleMute}
              title={muted ? "Activar micrófono (M)" : "Silenciar (M)"}
            >
              {muted ? <MicOff size={15} /> : <Mic size={15} />}
            </button>
            <button
              className={`btn btn-icon ${deafened ? "btn-danger" : ""}`}
              onClick={onToggleDeafen}
              title={deafened ? "Reactivar audio" : "Ensordecer"}
            >
              {deafened ? <VolumeX size={15} /> : <Headphones size={15} />}
            </button>
            <button
              className={`btn btn-icon ${pttMode ? "btn-active" : ""}`}
              onClick={onTogglePtt}
              title={pttMode ? "Push-to-Talk activo (mantén Espacio)" : "Activar Push-to-Talk"}
            >
              <Radio size={15} />
            </button>
            <button
              className={`btn btn-icon ${settingsOpen ? "btn-active" : ""}`}
              onClick={() => setSettingsOpen((v) => !v)}
              title="Dispositivos y volumen por par"
            >
              <SlidersHorizontal size={14} />
            </button>
            <button className="btn btn-icon btn-danger" onClick={onLeaveVoice} title="Salir de voz">
              <PhoneOff size={15} />
            </button>
          </>
        )}

        {autoplayBlocked && (
          <button className="btn btn-primary" onClick={onResumeAudio} style={{ fontSize: 12 }}>
            Activar sonido remoto
          </button>
        )}

        {voicePeers.length > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginLeft: 4 }}>
            {voicePeers.map((p) => {
              const speaking = speakingIds.has(p.userId);
              return (
                <span
                  key={p.userId}
                  className={`voice-pill${speaking ? " speaking" : ""}`}
                  style={{ color: p.muted ? "var(--text-muted)" : "var(--text-primary)" }}
                  title={
                    p.userId === myUserId
                      ? "Tú"
                      : `Estado P2P: ${connStatuses.get(p.userId) || "conectando"}`
                  }
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: "50%",
                      background: statusDotColor(p.userId),
                    }}
                  />
                  {p.username}
                  {p.muted ? " 🔇" : ""}
                </span>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
