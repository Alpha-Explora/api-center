import { Badge } from "@/components/ui/badge";

export function ComingSoonBadge({ live = false }: { live?: boolean }) {
  return <Badge variant="secondary">{live ? "Not available in live yet" : "Coming soon"}</Badge>;
}
