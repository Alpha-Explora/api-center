import { createSearchAPI } from "fumadocs-core/search/server";
import { getDetailedOperations } from "@/lib/contracts";
import { getPublishedGuides } from "@/lib/guides";

export const revalidate = false;

export const { staticGET: GET } = createSearchAPI("advanced", {
  indexes: () => [
    ...getPublishedGuides().map((guide) => ({
      id: guide.url,
      title: guide.title,
      description: guide.description,
      url: guide.url,
      breadcrumbs: ["Guides", guide.section],
      structuredData: guide.data.structuredData,
    })),
    ...getDetailedOperations().map((operation) => ({
      id: `/reference/api/${operation.operationId}`,
      title: operation.summary,
      description: `${operation.method} ${operation.path}`,
      url: `/reference/api/${operation.operationId}`,
      breadcrumbs: ["API reference", operation.tag || "General"],
      structuredData: {
        headings: [],
        contents: [{ heading: undefined, content: [operation.description, `${operation.method} ${operation.path}`].filter(Boolean).join(" ") }],
      },
    })),
  ],
});
