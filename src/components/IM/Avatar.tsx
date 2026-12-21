import type { Person } from "@/store/imStore";

function avatarTone(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return String(Math.abs(hash) % 6);
}

export function Avatar({ person }: { person?: Person }) {
  const name = person?.name || person?.uid || "?";
  const avatar = person?.avatar;
  const hasPhoto = Boolean(avatar && /^data:image\/(?:png|jpeg|webp);base64,/.test(avatar));
  const tone = hasPhoto ? undefined : avatarTone(person?.uid || name);
  return <span className="im-avatar" data-tone={tone}>
    {hasPhoto ? <img src={avatar} alt="" /> : Array.from(name)[0].toUpperCase()}
    {person?.online && <i aria-hidden="true" />}
  </span>;
}
