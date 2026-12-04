import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Morcoin: worked today? Get paid today.",
  description:
    "Get your wages the same day you work. Once your manager approves your hours, Morcoin pays you in stablecoins that day. Join your company's waitlist.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="nav">
          <a href="/" className="brand">
            <span className="brand-dot" aria-hidden /> Morcoin
          </a>
          <a href="/#join" className="nav-cta">Get early access</a>
        </header>
        {children}
        <footer className="footer">
          <span>© {new Date().getFullYear()} Morcoin</span>
          <a href="https://x.com/morcoins" target="_blank" rel="noreferrer">@morcoins on X</a>
        </footer>
      </body>
    </html>
  );
}
