import { readFile } from "fs/promises";
import path from "path";
import { ImageResponse } from "next/og";

export const alt = "Morcoin: worked today? Get paid today. Building same-day pay through stablecoins.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

// The preview card shown when someone shares a morcoins.site link.
const font = (weight: number) =>
  readFile(path.join(process.cwd(), `node_modules/@fontsource/inter/files/inter-latin-${weight}-normal.woff`));

export default async function OpengraphImage() {
  const [semibold, extrabold] = await Promise.all([font(600), font(800)]);
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between",
          padding: "72px 80px", color: "#eef0f7", fontFamily: "Inter",
          background: "radial-gradient(900px 500px at 15% 10%, #2a46d8 0%, transparent 60%), radial-gradient(700px 400px at 95% 100%, #1d6b55 0%, transparent 60%), #07080c",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 18, fontSize: 40, fontWeight: 800 }}>
          <div style={{ width: 34, height: 34, borderRadius: 999, background: "#4f7cff", border: "7px solid #c9d3ff" }} />
          Morcoin
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 22 }}>
          <div style={{ display: "flex", flexWrap: "wrap", fontSize: 92, fontWeight: 800, letterSpacing: -2, lineHeight: 1.04 }}>
            <span>Worked today?&nbsp;</span>
            <span style={{ color: "#c9d3ff" }}>Get paid today.</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 14, fontSize: 34, fontWeight: 600, color: "#9097ab" }}>
            <div style={{ width: 14, height: 14, borderRadius: 999, background: "#5ee0a0" }} />
            Building same-day pay through stablecoins
          </div>
        </div>
        <div style={{ display: "flex", fontSize: 30, color: "#c9d3ff", fontWeight: 600 }}>morcoins.site</div>
      </div>
    ),
    {
      ...size,
      fonts: [
        { name: "Inter", data: semibold, weight: 600, style: "normal" },
        { name: "Inter", data: extrabold, weight: 800, style: "normal" },
      ],
    },
  );
}
