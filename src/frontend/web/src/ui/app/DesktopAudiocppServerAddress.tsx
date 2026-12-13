import { useDesktopAudiocppServerAddress } from "@/hooks/useDesktopAudiocppServer";

/** Mounted with the app shell so a server Animama starts always has its address saved (D23). */
export function DesktopAudiocppServerAddress() {
  useDesktopAudiocppServerAddress();
  return null;
}
