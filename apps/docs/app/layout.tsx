import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { RootProvider } from "fumadocs-ui/provider/next";
import "./globals.css";

const geistSans = Geist({ subsets: ["latin"], variable: "--font-geist-sans" });
const geistMono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" });

export const metadata: Metadata = {
  title: { default: "APICenter Docs", template: "%s | APICenter Docs" },
  description: "Call email, SMS, one-time codes, Google sign-in, geolocation and payments from your backend through one API and one key.",
  icons: {
    icon: [{ url: "/favicon.ico", sizes: "48x48" }, { url: "/brand/apicenter-mark.svg", type: "image/svg+xml" }],
    apple: "/brand/apicenter-app-icon.png",
  },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable}`} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        <RootProvider theme={{ defaultTheme: "system", enableSystem: true }} search={{ options: { type: "static" } }}>
          {children}
        </RootProvider>
      </body>
    </html>
  );
}
