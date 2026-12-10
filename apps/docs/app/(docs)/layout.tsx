import { DocsLayout } from "fumadocs-ui/layouts/notebook";
import { baseOptions } from "@/lib/layout-options";
import { getFumadocsPageTree } from "@/lib/source";

export default function DocsGroupLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <DocsLayout {...baseOptions} tree={getFumadocsPageTree()} nav={{ ...baseOptions.nav, mode: "top" }} sidebar={{ defaultOpenLevel: 0, collapsible: true }}>
      {children}
    </DocsLayout>
  );
}
