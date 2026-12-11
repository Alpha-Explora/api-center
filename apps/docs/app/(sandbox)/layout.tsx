import { HomeLayout } from "fumadocs-ui/layouts/home";
import { baseOptions } from "@/lib/layout-options";

export default function SandboxGroupLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <HomeLayout {...baseOptions}>
      {children}
    </HomeLayout>
  );
}
