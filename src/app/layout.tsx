import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ClinicSuite",
  description: "Gestión integral para clínicas estéticas",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="es">
      <body className="antialiased">{children}</body>
    </html>
  );
}
