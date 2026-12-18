import React, { useEffect, useState } from "react";
import { api, RoomRecord, UserInfo } from "./api/client";
import { loadIdentityKeys, StoredIdentity } from "./crypto/keyStore";
import { AuthScreen } from "./components/AuthScreen";
import { LobbyScreen } from "./components/LobbyScreen";
import { StudyRoom } from "./components/StudyRoom";

export const App: React.FC = () => {
  const [checking, setChecking] = useState(true);
  const [user, setUser] = useState<UserInfo | null>(null);
  const [identity, setIdentity] = useState<StoredIdentity | null>(null);
  const [activeRoom, setActiveRoom] = useState<{
    room: RoomRecord;
    roomKey: CryptoKey;
  } | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const { user: me } = await api.me();
        const stored = await loadIdentityKeys(me.id);
        if (stored) {
          setUser(me);
          setIdentity(stored);
        }
      } catch {
        // Sin sesión activa
      } finally {
        setChecking(false);
      }
    })();
  }, []);

  if (checking) {
    return (
      <div className="center-screen">
        <span style={{ color: "var(--text-secondary)", fontSize: 14 }}>
          Cargando Agora...
        </span>
      </div>
    );
  }

  if (!user || !identity) {
    return (
      <AuthScreen
        onAuthenticated={(u, id) => {
          setUser(u);
          setIdentity(id);
        }}
      />
    );
  }

  if (activeRoom) {
    return (
      <StudyRoom
        initialRoom={activeRoom.room}
        initialRoomKey={activeRoom.roomKey}
        user={user}
        identity={identity}
        onExit={() => setActiveRoom(null)}
      />
    );
  }

  return (
    <LobbyScreen
      user={user}
      identity={identity}
      onUserUpdated={setUser}
      onEnterRoom={(room, roomKey) => setActiveRoom({ room, roomKey })}
      onLogout={async () => {
        await api.logout();
        setUser(null);
        setIdentity(null);
      }}
    />
  );
};
