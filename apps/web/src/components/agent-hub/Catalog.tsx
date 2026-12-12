import type { HubDetail, HubRule, HubTool } from "@agenteschat/client";
import {
  BulkBar,
  Button,
  Checkbox,
  Disclosure,
  EmptyState,
  Icon,
  Menu,
  MenuHeading,
  MenuItem,
  MenuSeparator,
  SearchField,
  Select,
  Switch,
  useSelection,
} from "@agenteschat/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { assign, type Choice, type Filter, filterTools, groupTools, matches, type Scope, withActive } from "./policy";

type CatalogProps = {
  base: HubDetail;
  scope: Scope;
  compare: string;
  rules: HubRule[];
  active: Set<string>;
  changed: Set<string>;
  setRules: (rules: HubRule[]) => void;
  setActive: (active: Set<string>) => void;
};
const pageSize = 40;
const choices = ["none", "allow", "approve", "deny"] as const;

export function Catalog(props: CatalogProps) {
  const { t } = useTranslation();
  const { base, rules, scope, compare, active, changed } = props;
  const [search, setSearch] = useState("");
  const [source, setSource] = useState("all");
  const [effect, setEffect] = useState("all");
  const [state, setState] = useState<Filter>("all");
  const filter = state === "differentRules" && !compare ? "all" : state;
  const [limit, setLimit] = useState(pageSize);
  const decisions = (roleId: string) =>
    new Map(rules.filter((r) => matches(r, { ...scope, roleId })).map((r) => [r.bindingId, r.decision]));
  const selected = decisions(scope.roleId);
  const comparison = decisions(compare);
  const shown = filterTools(base.tools, { search, source, effect, filter, selected, comparison, active, changed });
  const filters: Filter[] = ["on", "off", ...choices, "pendingChanges"];
  if (compare) filters.push("differentRules");
  const filtered = search || source !== "all" || effect !== "all" || filter !== "all";
  const reset = () => {
    setSource("all");
    setEffect("all");
    setSearch("");
    setState("all");
    setLimit(pageSize);
  };
  const options = (values: readonly (Filter | "agent" | "workspace" | "destructive" | "read" | "write")[]) =>
    values.map((value) => ({ value, label: t(`agentHubWeb.${value}`) }));
  return (
    <div className="hub-stack hub-catalog">
      <div className="hub-filters">
        <SearchField
          size="sm"
          aria-label={t("agentHubWeb.search")}
          placeholder={t("agentHubWeb.search")}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setLimit(pageSize);
          }}
        />
        {base.tools.some((x) => x.source === "agent") && base.tools.some((x) => x.source === "workspace") && (
          <Select
            size="sm"
            aria-label={t("agentHubWeb.source")}
            value={source}
            onValueChange={(v) => {
              setSource(v);
              setLimit(pageSize);
            }}
            options={[{ value: "all", label: t("agentHubWeb.allSources") }, ...options(["agent", "workspace"])]}
          />
        )}
        <Select
          size="sm"
          aria-label={t("agentHubWeb.risk")}
          value={effect}
          onValueChange={(v) => {
            setEffect(v);
            setLimit(pageSize);
          }}
          options={[{ value: "all", label: t("agentHubWeb.allEffects") }, ...options(["read", "write", "destructive"])]}
        />
        <Select
          size="sm"
          aria-label={t("agentHubWeb.access")}
          value={filter}
          onValueChange={(v) => {
            setState(v as Filter);
            setLimit(pageSize);
          }}
          options={[{ value: "all", label: t("agentHubWeb.allStates") }, ...options(filters)]}
        />
      </div>
      {!shown.length ? (
        <EmptyState
          size="inline"
          icon="search"
          title={t("agentHubWeb.noMatches")}
          actions={
            <Button size="sm" onClick={reset}>
              {t("agentHubWeb.resetFilters")}
            </Button>
          }
        />
      ) : (
        <ToolRows
          key={JSON.stringify([scope, compare, search, source, effect, filter, base.policyVersion])}
          {...props}
          shown={shown}
          selected={selected}
          comparison={comparison}
          limit={limit}
          reset={filtered ? reset : undefined}
        />
      )}
      {shown.length > limit && (
        <Button onClick={() => setLimit(limit + pageSize)}>
          {t("agentHubWeb.moreTools", { remaining: shown.length - limit })}
        </Button>
      )}
    </div>
  );
}

function ToolRows({
  scope,
  base,
  compare,
  shown,
  selected,
  comparison,
  active,
  setActive,
  rules,
  setRules,
  changed,
  limit,
  reset,
}: CatalogProps & {
  shown: HubTool[];
  selected: Map<string, Choice>;
  comparison: Map<string, Choice>;
  limit: number;
  reset?: () => void;
}) {
  const { t } = useTranslation();
  const role = base.roles.find((r) => r.id === scope.roleId);
  const other = base.roles.find((r) => r.id === compare);
  const selection = useSelection(shown.map((tool) => tool.bindingId));
  const ruleOptions = choices.map((value) => ({ value, label: t(`agentHubWeb.${value}`) }));
  const pickAll = t("agentHubWeb.selectMatches", { total: shown.length });
  const grouped = groupTools(shown);
  const [folded, setFolded] = useState(new Set<string>());
  const batch = (action: Choice | "on" | "off") => {
    if (action === "on" || action === "off") setActive(withActive(active, selection.picked, action === "on"));
    else if (role) setRules(assign(rules, scope, [...selection.picked], action));
    selection.clear();
  };
  let remaining = limit;
  return (
    <div className="hub-stack hub-tool-list ac-bulkbar-room">
      <div className="hub-row hub-pick">
        <Checkbox checked={selection.all} aria-label={pickAll} onCheckedChange={selection.toggleAll} />
        <Button variant="link" onClick={selection.toggleAll}>
          {selection.all === true ? t("agentHubWeb.clearSelection") : pickAll}
        </Button>
        {reset && (
          <Button size="sm" variant="ghost" onClick={reset}>
            {t("agentHubWeb.resetFilters")}
          </Button>
        )}
      </div>
      <div className="hub-head" aria-hidden="true">
        <span>{t("agentHubWeb.tool")}</span>
        <span>{role?.name ?? t("agentHubWeb.role")}</span>
        <span>{t("agentHubWeb.active")}</span>
      </div>
      {grouped.map(({ source, prefix, tools }) => {
        if (remaining <= 0) return null;
        const groupKey = JSON.stringify([source, prefix]);
        const closed = folded.has(groupKey);
        const page = tools.slice(0, remaining);
        remaining -= page.length;
        const title = prefix ? [t(`agentHubWeb.${source}`), prefix].join(" · ") : t(`agentHubWeb.${source}`);
        const count = tools.filter((tool) => selection.has(tool.bindingId)).length;
        return (
          <section className="hub-tool-group" key={`${source}/${prefix}`}>
            <div className="hub-row hub-group-title">
              {grouped.length > 1 && (
                <Checkbox
                  aria-label={t("agentHubWeb.selectTool", { name: title })}
                  checked={count === 0 ? false : count === tools.length ? true : "indeterminate"}
                  onCheckedChange={(v) =>
                    selection.set(
                      withActive(
                        selection.picked,
                        tools.map((x) => x.bindingId),
                        v,
                      ),
                    )
                  }
                />
              )}
              <Button
                variant="ghost"
                size="sm"
                className="hub-group-button"
                aria-expanded={!closed}
                onClick={() => setFolded(withActive(folded, [groupKey], !closed))}
              >
                <Icon name={closed ? "chevronRight" : "chevronDown"} size={14} />
                {title}
              </Button>
              <span className="hub-meta hub-count">
                {t("agentHubWeb.enabledTools", {
                  enabled: tools.filter((x) => active.has(x.bindingId)).length,
                  total: tools.length,
                })}
              </span>
            </div>
            {!closed &&
              page.map((x) => {
                const id = x.bindingId;
                const rule = selected.get(id) ?? "none";
                const on = active.has(id);
                const name = x.title === x.name ? x.name : [x.title, x.name].join(" · ");
                return (
                  <div key={id} className="hub-tool" data-picked={selection.has(id)}>
                    <Checkbox
                      aria-label={t("agentHubWeb.selectTool", { name })}
                      checked={selection.has(id)}
                      onCheckedChange={(v) => selection.toggle(id, v)}
                    />
                    <div className="hub-tool-info">
                      <ToolInfo tool={x} />
                      <div className="hub-row hub-meta">
                        {other && (
                          <span>
                            {other.name} · {t(`agentHubWeb.${comparison.get(id) ?? "none"}`)}
                          </span>
                        )}
                        {changed.has(id) && <span className="hub-edited">{t("agentHubWeb.pendingChanges")}</span>}
                        {!on && (rule === "allow" || rule === "approve") && (
                          <span className="hub-edited">{t("agentHubWeb.toolOffWarning")}</span>
                        )}
                      </div>
                    </div>
                    <div className="hub-tool-rule">
                      <Select
                        size="sm"
                        aria-label={name}
                        value={rule}
                        options={ruleOptions}
                        disabled={!role}
                        onValueChange={(v) => setRules(assign(rules, scope, [id], v))}
                      />
                    </div>
                    <Switch
                      checked={on}
                      aria-label={t("agentHubWeb.toggleTool", { name })}
                      onCheckedChange={(v) => setActive(withActive(active, [id], v))}
                    />
                  </div>
                );
              })}
          </section>
        );
      })}
      {selection.count > 0 && (
        <BulkBar
          label={t("agentHubWeb.editSelected")}
          count={t("agentHubWeb.selectedTools", { total: selection.count })}
          selectAll={{ label: pickAll, checked: selection.all, onToggle: selection.toggleAll }}
          clear={{ label: t("agentHubWeb.clearSelection"), onClear: selection.clear }}
        >
          <Menu side="top" trigger={<Button size="sm">{t("agentHubWeb.editSelected")}</Button>}>
            {role && (
              <>
                <MenuHeading>
                  {t("agentHubWeb.toolRule", { role: role.name })} · {t(`agentHubWeb.${scope.context}`)}
                </MenuHeading>
                {ruleOptions.map(({ value, label }) => (
                  <MenuItem key={value} onSelect={() => batch(value)}>
                    {label}
                  </MenuItem>
                ))}
                <MenuSeparator />
              </>
            )}
            <MenuHeading>{t("agentHubWeb.active")}</MenuHeading>
            <MenuItem onSelect={() => batch("on")}>{t("agentHubWeb.enableSelected")}</MenuItem>
            <MenuItem onSelect={() => batch("off")}>{t("agentHubWeb.disableSelected")}</MenuItem>
          </Menu>
        </BulkBar>
      )}
    </div>
  );
}

function ToolInfo({ tool }: { tool: HubTool }) {
  const { t } = useTranslation();
  const [details, setDetails] = useState(false);
  const [schema, setSchema] = useState(false);
  return (
    <Disclosure
      summary={
        <span className="hub-tool-summary">
          <span className="hub-title" title={tool.title}>
            {tool.title}
          </span>
          <span className="hub-effect" data-effect={tool.effect}>
            {t(`agentHubWeb.${tool.effect}`)}
          </span>
        </span>
      }
      onOpenChange={setDetails}
    >
      {details && (
        <div className="hub-tool-details">
          <strong>{tool.title}</strong>
          {tool.title !== tool.name && <code>{tool.name}</code>}
          <span>{tool.description}</span>
          <span className="hub-meta">
            {t("agentHubWeb.revision", { revision: tool.revision })} · {new Date(tool.syncedAt).toLocaleString()}
          </span>
          <Disclosure summary={t("agentHubWeb.schema")} open={schema} onOpenChange={setSchema}>
            {schema && <pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre>}
          </Disclosure>
        </div>
      )}
    </Disclosure>
  );
}
