import { Users } from "lucide-react";
import type { Person } from "@/store/imStore";

export function Avatar({ person, lobby }: { person?: Person; lobby?: boolean }) {
  const name = person?.name || person?.uid || "?";
  const avatar = person?.avatar;
  return <span className={"im-avatar" + (lobby ? " im-lobby" : "")}>
    {lobby ? <Users size={19} /> : avatar && /^data:image\/(?:png|jpeg|webp);base64,/.test(avatar)
      ? <img src={avatar} alt="" /> : Array.from(name)[0].toUpperCase()}
    {person?.online && <i />}
  </span>;
}
