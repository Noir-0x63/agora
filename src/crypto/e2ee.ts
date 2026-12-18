const ENC_ALGO: AesKeyGenParams = { name: "AES-GCM", length: 256 };
const ECDH_ALGO: EcKeyGenParams = { name: "ECDH", namedCurve: "P-256" };

// 1. Generar identidad criptográfica al registrarse (extractable: false por defecto)
export async function generateIdentityKeyPair(extractable = false): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(ECDH_ALGO, extractable, ["deriveKey"]);
}

export async function exportPublicKey(key: CryptoKey): Promise<string> {
  return JSON.stringify(await crypto.subtle.exportKey("jwk", key));
}

// 2. Generar llave simétrica para una sala de estudio
export async function generateRoomKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey(ENC_ALGO, true, ["encrypt", "decrypt"]);
}

// 3. Envolver la llave de sala para un participante (ECDH -> AES-GCM)
export async function wrapRoomKeyForMember(
  roomKey: CryptoKey,
  myPrivateKey: CryptoKey,
  memberPublicKeyJwk: string
): Promise<string> {
  const memberPub = await crypto.subtle.importKey(
    "jwk",
    JSON.parse(memberPublicKeyJwk),
    ECDH_ALGO,
    false,
    []
  );
  const wrappingKey = await crypto.subtle.deriveKey(
    { name: "ECDH", public: memberPub },
    myPrivateKey,
    ENC_ALGO,
    false,
    ["encrypt"]
  );
  const rawRoomKey = await crypto.subtle.exportKey("raw", roomKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wrappingKey, rawRoomKey);

  return JSON.stringify({
    iv: Array.from(iv),
    data: Array.from(new Uint8Array(encrypted)),
  });
}

// 4. Desenvolver la llave de sala al entrar
export async function unwrapRoomKey(
  wrappedPayload: string,
  myPrivateKey: CryptoKey,
  senderPublicKeyJwk: string
): Promise<CryptoKey> {
  const { iv, data } = JSON.parse(wrappedPayload);
  const senderPub = await crypto.subtle.importKey(
    "jwk",
    JSON.parse(senderPublicKeyJwk),
    ECDH_ALGO,
    false,
    []
  );
  const wrappingKey = await crypto.subtle.deriveKey(
    { name: "ECDH", public: senderPub },
    myPrivateKey,
    ENC_ALGO,
    false,
    ["decrypt"]
  );
  const rawKey = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(iv) },
    wrappingKey,
    new Uint8Array(data)
  );
  return crypto.subtle.importKey("raw", rawKey, ENC_ALGO, true, ["encrypt", "decrypt"]);
}

// 5. Cifrar/Descifrar cualquier carga útil (chat, deltas Yjs, blobs PDF)
export async function encryptBytes(
  roomKey: CryptoKey,
  plain: Uint8Array
): Promise<{ iv: Uint8Array; ciphertext: Uint8Array }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, roomKey, plain)
  );
  return { iv, ciphertext };
}

export async function decryptBytes(
  roomKey: CryptoKey,
  iv: Uint8Array,
  ciphertext: Uint8Array
): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv }, roomKey, ciphertext)
  );
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export async function encryptJson(
  roomKey: CryptoKey,
  payload: unknown
): Promise<{ iv: number[]; ciphertext: number[] }> {
  const { iv, ciphertext } = await encryptBytes(
    roomKey,
    textEncoder.encode(JSON.stringify(payload))
  );
  return {
    iv: Array.from(iv),
    ciphertext: Array.from(ciphertext),
  };
}

export async function decryptJson<T = unknown>(
  roomKey: CryptoKey,
  iv: number[] | Uint8Array,
  ciphertext: number[] | Uint8Array
): Promise<T> {
  const plain = await decryptBytes(
    roomKey,
    iv instanceof Uint8Array ? iv : new Uint8Array(iv),
    ciphertext instanceof Uint8Array ? ciphertext : new Uint8Array(ciphertext)
  );
  return JSON.parse(textDecoder.decode(plain)) as T;
}
