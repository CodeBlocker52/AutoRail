import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";

// Self-hosted (SIL OFL 1.1, licenses in app/fonts/): `next build` makes no network calls for fonts, so CI can't fail on
// a transient fetch from fonts.googleapis.com. Same families, weights, latin subset, variables and display as before.
const serif = localFont({
  src: [
    { path: "./fonts/libre-baskerville-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/libre-baskerville-latin-400-italic.woff2", weight: "400", style: "italic" },
    { path: "./fonts/libre-baskerville-latin-700-normal.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-serif",
  display: "optional",
  fallback: ["Georgia", "Times New Roman", "serif"],
});
const sans = localFont({
  src: [
    { path: "./fonts/ibm-plex-sans-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/ibm-plex-sans-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/ibm-plex-sans-latin-600-normal.woff2", weight: "600", style: "normal" },
  ],
  variable: "--font-sans",
  display: "swap",
  fallback: ["system-ui", "-apple-system", "Segoe UI", "Arial", "sans-serif"],
});
const mono = localFont({
  src: [
    { path: "./fonts/ibm-plex-mono-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/ibm-plex-mono-latin-500-normal.woff2", weight: "500", style: "normal" },
  ],
  variable: "--font-mono",
  display: "swap",
  fallback: ["ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
});

export const metadata: Metadata = {
  title: { default: "Autorail: Working capital for the vendors who train frontier AI", template: "%s · Autorail" },
  description:
    "Autorail turns a lab-confirmed invoice into tUSD8 working capital. Agents spend it only on approved annotators and GPUs, and the lab's payment repays lenders first, in one transaction on QDay Aevum.",
  metadataBase: new URL("https://autorail.example"),
};

export const viewport: Viewport = { themeColor: "#F8F7F3" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${serif.variable} ${sans.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
