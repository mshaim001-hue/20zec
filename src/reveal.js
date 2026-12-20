export async function verifyReveal({secret,salt,commitment}, subtle=globalThis.crypto?.subtle) {
  if (!subtle || typeof secret!=='string' || typeof salt!=='string' || !/^[0-9a-f]{64}$/i.test(commitment || '')) return null;
  const digest=await subtle.digest('SHA-256',new TextEncoder().encode(secret + salt));
  const hex=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
  return hex===commitment.toLowerCase();
}
