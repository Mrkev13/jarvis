"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import {
  AreaBadge,
  Button,
  ContentContainer,
  EmptyState,
  EntityList,
  EntityRow,
  ErrorState,
  FormField,
  fieldClass,
  HudLabel,
  LoadingState,
  PageHeader,
  PageSection,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { useModuleAccess } from "@/hooks/useModules";
import { canSearchTopic, countLabel, hiddenNote, topicExact, topicGroups, topicHref, topicQuery, type TopicPayload } from "@/lib/topic";
import type { SearchResult } from "@/lib/search";

/**
 * Téma napříč Hubem: „vše k předmětu / projektu X" – úkoly, materiály, termíny, testy, kartičky, poznámky a další
 * záznamy, které téma zmiňují. Deterministicky ze stejných zdrojů jako Ctrl+K (GET /topic), bez LLM a bez Financí.
 */
export default function TopicPage() {
  // useSearchParams (?q=) potřebuje v Next 16 hranici Suspense
  return (
    <Suspense fallback={<ContentContainer><LoadingState lines={4} label="Načítám téma…" /></ContentContainer>}>
      <TopicPageInner />
    </Suspense>
  );
}

function ResultRow({ r }: { r: SearchResult }) {
  return (
    <EntityRow
      title={<Link href={r.href} className="hover:text-accent-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70" data-testid="topic-result">{r.title}</Link>}
      badges={<AreaBadge area={r.area} />}
      meta={r.subtitle || undefined}
    />
  );
}

function TopicPageInner() {
  const router = useRouter();
  const query = topicQuery(useSearchParams().get("q"));
  const [draft, setDraft] = useState(query);
  const { access } = useModuleAccess();
  const res = useApiResource<TopicPayload>(canSearchTopic(query) ? `/topic?q=${encodeURIComponent(query)}` : null);
  const data = res.data;
  const groups = data ? topicGroups(data, access) : [];
  const exact = data ? topicExact(data, access) : [];
  const shown = exact.length + groups.reduce((n, g) => n + g.results.length, 0);

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Téma napříč Hubem</HudLabel>}
        title={query ? `Vše k tématu „${query}“` : "Vše k tématu"}
        subtitle="Úkoly, materiály, termíny, testy, kartičky, poznámky a další záznamy, které téma zmiňují. Finance sem nepatří."
      />

      <form
        role="search"
        aria-label="Hledat téma"
        className="mb-6 flex max-w-xl items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSearchTopic(draft)) router.replace(topicHref(draft));
        }}
      >
        <FormField label="Téma" className="flex-1">
          {(p) => <input {...p} type="search" value={draft} placeholder="Předmět, projekt, kurz…" onChange={(e) => setDraft(e.target.value)} className={fieldClass} />}
        </FormField>
        <Button type="submit" variant="primary" disabled={!canSearchTopic(draft)}>Zobrazit</Button>
      </form>

      {!canSearchTopic(query) ? (
        <EmptyState>Zadej aspoň 2 znaky – například název předmětu, projektu nebo kurzu.</EmptyState>
      ) : res.loading ? (
        <LoadingState lines={5} label="Skládám všechno k tématu…" />
      ) : res.status === "error" || !data ? (
        <ErrorState message={res.error} onRetry={() => void res.reload()} />
      ) : shown === 0 ? (
        <EmptyState>K tématu „{query}“ nic nemám. Zkus kratší tvar slova nebo jiný název.</EmptyState>
      ) : (
        <div className="space-y-6">
          <p className="text-sm text-ink-muted" role="status" data-testid="topic-count">
            {countLabel(shown)}{hiddenNote(data) ? ` · ${hiddenNote(data)}` : ""}
          </p>
          {exact.length ? (
            <PageSection labelledBy="topic-exact" title="Přesná shoda">
              <EntityList label="Přesná shoda">{exact.map((r) => <ResultRow key={r.id} r={r} />)}</EntityList>
            </PageSection>
          ) : null}
          {groups.map((g) => (
            <PageSection key={g.key} labelledBy={`topic-${g.key}`} title={`${g.label} · ${g.results.length}`}>
              <EntityList label={g.label}>{g.results.map((r) => <ResultRow key={r.id} r={r} />)}</EntityList>
            </PageSection>
          ))}
        </div>
      )}
    </ContentContainer>
  );
}
