import type { Metadata } from "next";
import { Inter } from "next/font/google";
import NextAuthSessionProvider from "@/components/session-provider";
import { ToastProvider } from "@/components/ui/toast";
import { RunStateProvider } from "@/components/run-state-provider";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-sans",
});

export const metadata: Metadata = {
  title: {
    default: "SignalRank",
    template: "%s · SignalRank",
  },
  description: "A focused job search, ranked around you.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      data-signalrank-app="1"
      className={`${inter.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{document.documentElement.setAttribute("data-signalrank-app","1");var t=localStorage.getItem("signalrank-theme");var d=t==="dark"||((!t||t==="system")&&window.matchMedia("(prefers-color-scheme: dark)").matches);document.documentElement.classList.toggle("dark",d);}catch(e){}})();`,
          }}
        />
      </head>
      <body className="min-h-full font-sans">
        <NextAuthSessionProvider>
          <ToastProvider>
            <RunStateProvider>{children}</RunStateProvider>
          </ToastProvider>
        </NextAuthSessionProvider>
      </body>
    </html>
  );
}
