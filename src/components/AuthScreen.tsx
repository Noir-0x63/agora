import React, { useState } from "react";
import { Lock, KeyRound, Download, Upload, ShieldAlert } from "lucide-react";
import { api, UserInfo } from "../api/client";
import { exportPublicKey, generateIdentityKeyPair } from "../crypto/e2ee";
import { loadIdentityKeys, saveIdentityKeys, StoredIdentity } from "../crypto/keyStore";
import {
  createProtectedBackupAndNonExtractablePair,
  importRecoveryBundle,
} from "../crypto/recovery";
import { useToast } from "./ToastProvider";

interface AuthScreenProps {
  onAuthenticated: (user: UserInfo, identity: StoredIdentity) => void;
}

export const AuthScreen: React.FC<AuthScreenProps> = ({ onAuthenticated }) => {
  const { toast } = useToast();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [recoveryPhrase, setRecoveryPhrase] = useState("");
  const [needsRecoveryUser, setNeedsRecoveryUser] = useState<UserInfo | null>(null);
  const [recoveryFileText, setRecoveryFileText] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      let pair: CryptoKeyPair;
      let publicKeyJwk: string;

      if (recoveryPhrase.trim().length >= 6) {
        const tempExtractable = await generateIdentityKeyPair(true);
        publicKeyJwk = await exportPublicKey(tempExtractable.publicKey);
        const { bundle, nonExtractablePair } = await createProtectedBackupAndNonExtractablePair(
          tempExtractable,
          publicKeyJwk,
          recoveryPhrase.trim()
        );
        pair = nonExtractablePair;

        const blob = new Blob([JSON.stringify(bundle, null, 2)], {
          type: "application/json",
        });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `${username.trim() || "study"}-identity.studykey`;
        a.click();
        URL.revokeObjectURL(a.href);
        toast("Respaldo .studykey descargado. Guárdalo en un lugar seguro.", "success");
      } else {
        pair = await generateIdentityKeyPair(false);
        publicKeyJwk = await exportPublicKey(pair.publicKey);
      }

      const { user } = await api.register(username.trim(), password, publicKeyJwk);
      const identity: StoredIdentity = {
        userId: user.id,
        privateKey: pair.privateKey,
        publicKey: pair.publicKey,
        publicKeyJwk,
      };
      await saveIdentityKeys(identity);
      onAuthenticated(user, identity);
    } catch (err: any) {
      setError(err.message || "Error al registrar usuario");
    } finally {
      setLoading(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const { user } = await api.login(username.trim(), password);
      const existingIdentity = await loadIdentityKeys(user.id);
      if (existingIdentity) {
        onAuthenticated(user, existingIdentity);
      } else {
        setNeedsRecoveryUser(user);
      }
    } catch (err: any) {
      setError(err.message || "Credenciales inválidas");
    } finally {
      setLoading(false);
    }
  };

  const handleImportRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!needsRecoveryUser) return;
    setError("");
    setLoading(true);
    try {
      const imported = await importRecoveryBundle(recoveryFileText, recoveryPhrase);
      const identity: StoredIdentity = {
        userId: needsRecoveryUser.id,
        privateKey: imported.privateKey,
        publicKey: imported.publicKey,
        publicKeyJwk: imported.publicKeyJwk,
      };
      await saveIdentityKeys(identity);
      toast("Identidad E2EE restaurada en este dispositivo", "success");
      onAuthenticated(needsRecoveryUser, identity);
    } catch (err: any) {
      setError("Frase de recuperación o archivo inválido: " + (err.message || ""));
    } finally {
      setLoading(false);
    }
  };

  if (needsRecoveryUser) {
    return (
      <div className="center-screen">
        <form className="glass-panel auth-card" onSubmit={handleImportRecovery}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}>
            <KeyRound size={20} color="var(--text-primary)" />
            <h2 style={{ margin: 0, fontSize: 18 }}>Recuperar llave E2EE</h2>
          </div>
          <p style={{ color: "var(--text-secondary)", fontSize: 13, lineHeight: 1.5 }}>
            Iniciaste sesión como <strong>{needsRecoveryUser.username}</strong> en un dispositivo nuevo.
            Importa tu archivo <code>.studykey</code> para descifrar tus salas.
          </p>

          <label style={{ display: "block", marginBottom: 12 }}>
            <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>Archivo .studykey</span>
            <div style={{ marginTop: 6 }}>
              <input
                type="file"
                accept=".studykey,.json"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (file) setRecoveryFileText(await file.text());
                }}
              />
            </div>
          </label>

          <label style={{ display: "block", marginBottom: 14 }}>
            <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>Frase de recuperación</span>
            <input
              type="password"
              className="input"
              style={{ marginTop: 6 }}
              value={recoveryPhrase}
              onChange={(e) => setRecoveryPhrase(e.target.value)}
              required
            />
          </label>

          {error && <p style={{ color: "var(--danger)", fontSize: 13 }}>{error}</p>}

          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={loading || !recoveryFileText}
            >
              <Upload size={15} /> Importar llave
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setNeedsRecoveryUser(null);
                api.logout();
              }}
            >
              Cancelar
            </button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="center-screen">
      <div className="glass-panel auth-card">
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
          <Lock size={20} color="var(--text-primary)" />
          <h1 style={{ margin: 0, fontSize: 20, fontWeight: 600 }}>Agora</h1>
        </div>
        <p style={{ margin: "0 0 18px", color: "var(--text-secondary)", fontSize: 13 }}>
          Salas de estudio colaborativas con cifrado de extremo a extremo.
        </p>

        <div style={{ display: "flex", gap: 8, marginBottom: 18 }}>
          <button
            type="button"
            className={`btn ${mode === "login" ? "btn-active" : ""}`}
            style={{ flex: 1 }}
            onClick={() => {
              setMode("login");
              setError("");
            }}
          >
            Iniciar sesión
          </button>
          <button
            type="button"
            className={`btn ${mode === "register" ? "btn-active" : ""}`}
            style={{ flex: 1 }}
            onClick={() => {
              setMode("register");
              setError("");
            }}
          >
            Crear cuenta
          </button>
        </div>

        <form onSubmit={mode === "login" ? handleLogin : handleRegister}>
          <label style={{ display: "block", marginBottom: 12 }}>
            <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>Usuario</span>
            <input
              className="input"
              style={{ marginTop: 5 }}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="tu_usuario"
              required
              minLength={2}
              maxLength={32}
            />
          </label>

          <label style={{ display: "block", marginBottom: 12 }}>
            <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>Contraseña</span>
            <input
              type="password"
              className="input"
              style={{ marginTop: 5 }}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Mínimo 8 caracteres"
              required
              minLength={8}
            />
          </label>

          {mode === "register" && (
            <>
              <label style={{ display: "block", marginBottom: 10 }}>
                <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                  Frase de recuperación (recomendado, descarga .studykey)
                </span>
                <input
                  type="password"
                  className="input"
                  style={{ marginTop: 5 }}
                  value={recoveryPhrase}
                  onChange={(e) => setRecoveryPhrase(e.target.value)}
                  placeholder="Mínimo 6 caracteres"
                />
              </label>

              {recoveryPhrase.trim().length < 6 && (
                <div
                  style={{
                    display: "flex",
                    gap: 8,
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "var(--warning-soft)",
                    border: "1px solid var(--warning-border)",
                    fontSize: 11.5,
                    color: "var(--warning)",
                    marginBottom: 14,
                    lineHeight: 1.45,
                  }}
                >
                  <ShieldAlert size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>
                    Tu llave privada se guarda como no extraíble en este navegador. Si omites la
                    frase de recuperación, no podrás exportarla después para usar otro dispositivo.
                  </span>
                </div>
              )}
            </>
          )}

          {error && <p style={{ color: "var(--danger)", fontSize: 13, marginTop: 0 }}>{error}</p>}

          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: "100%" }}
            disabled={loading}
          >
            {mode === "register" && recoveryPhrase.trim().length >= 6 && <Download size={15} />}
            {loading ? "Procesando..." : mode === "login" ? "Entrar" : "Registrar y generar llave"}
          </button>
        </form>
      </div>
    </div>
  );
};
