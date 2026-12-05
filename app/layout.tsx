import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Morcoin: worked today? Get paid today.",
  description:
    "Morcoin is building same-day pay through stablecoins: once your manager approves your hours, you get paid that day. Join your company's early access waitlist.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Lets CSS hide scroll-in content only when JS is running to reveal it. */}
        <script dangerouslySetInnerHTML={{ __html: "document.documentElement.classList.add('js')" }} />
      </head>
      <body>
        <div className="orbs" aria-hidden>
          <span /><span /><span />
        </div>
        <header className="nav">
          <a href="/" className="brand">
            <span className="brand-dot" aria-hidden /> Morcoin
          </a>
          <nav className="nav-links">
            <a href="/contact" className="nav-link">For businesses</a>
            <a href="/#join" className="nav-cta">
              <span className="cta-long">Get early access</span>
              <span className="cta-short">Join</span>
            </a>
          </nav>
        </header>
        {children}
        <footer className="footer">
          <span>© {new Date().getFullYear()} Morcoin · Building same-day pay through stablecoins</span>
          <span className="footer-links">
            <a href="/contact">Contact</a>
            <a href="https://x.com/morcoins" target="_blank" rel="noreferrer">@morcoins on X</a>
          </span>
        </footer>
      </body>
    </html>
  );
}
