import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Setup",
};

export default function DesktopSetupLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
