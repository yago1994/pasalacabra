import { formatDateLongES } from "./dailyIssue";

type WholeRing = {
  letterCount: number;
  /** Time played; left out of the message when it isn't known. */
  secondsUsed?: number;
  /** Today's game: its number and date. Nothing for a custom game. */
  daily?: { gameNo: number; date: Date };
};

/** What goes with the photo when somebody gets every letter right. */
export function wholeRingMessage({ letterCount, secondsUsed, daily }: WholeRing): string {
  const time = secondsUsed ? ` en ${Math.floor(secondsUsed / 60)}:${String(secondsUsed % 60).padStart(2, "0")}` : "";
  return [
    `🐐👑 ¡Pleno en ${daily ? "el Pasalacabra de hoy" : "Pasalacabra"}!`,
    `He acertado las ${letterCount} letras${time} y la cabra está muy impresionada.`,
    ...(daily ? [`No. ${daily.gameNo} · ${formatDateLongES(daily.date)}`] : []),
    `¿Puedes tú? Juega en https://pasalacabra.com`,
  ].join("\n");
}
