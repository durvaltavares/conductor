# Conductor Actions • Interaction review

30 December 2026 · Running build `09df0ea9` · Prototype brief for #63, #64 and #65

## Context

The first question on opening Actions should be easy to answer. Where is the work I care about, what is happening to it, and what can I do next?

I inspected the live All projects screen in an isolated browser and traced the group, row, selection and filter paths in the web code. The measurements below describe that browser session with the navigator open. They are not timing data from a usability study. Paths in the table are relative to `packages/web/src/actions/`.

| Priority | Finding and evidence | Proposed behavior |
|---|---|---|
| 1 | The picker searches project or group names. There is no corresponding Action query in the toolbar. Two different projects returned a row numbered #61 in the live overview. See `projectfilter.tsx:121–137`, `actions.ts:200–204`, `route.tsx:791–874,707–722`. | Give Action search the first usable space. Return every exact number match in scope, always with project and group. A description-only hit shows the matching line. |
| 1 | At 1280 px, Add group began at x=1582. At 390 px, Filter projects began at x=408 and one title was allocated 20 px. The header scrolls horizontally and titles truncate. See `actions.css:15–27,682–688` and `route.tsx:831–871`. | Put creation behind one visible **+ New** button with Action and Group choices. Use a full-width search row on phones, a filter sheet with active count, and stacked results. Collapse the navigator for a narrow preview. Check actual available pane width as well as window width. |
| 1 | Navigator and Actions each show All projects. The local switch can override the selected project. Opening an overview result can clear that switch. A group row instead expands in place. See `route.tsx:744–770,656–658,716,348–350`. | Show one effective scope. Start from navigator context, label any override explicitly and provide Return to project. Inspect a result without changing scope. Back restores the query, filters, ordering, scroll and focused row. |
| 1 | Active can render as Stalled and Hold as Blocked. The status filter still matches the underlying value. Waiting can replace the visible status too. See `actions.ts:33–39,106–115` and `route.tsx:354–364`. | Keep status and reason together, for example **Active · Stalled** or **Hold · Blocked**. Offer separate attention filters. Show the actual reason and one valid next step. |
| 2 | A checkbox announces deletion even though the selection also supports assignment. The group and item pickers use “give to…” while bulk uses “Assign selected…”. See `route.tsx:120–155,336–342,524–533,560–599`. | Label checkboxes “Select #203” plus title and project. Use Assign consistently. Label the group default separately and describe its effect on current items. Show the eligible count, exceptions and destination before acting. Keep delete visually separate with named confirmation. |
| 2 | Group progress counts all items, while results can be filtered. Empty views have different reset controls. See `actions.ts:73–74` and `route.tsx:606–612,660–690,700–709`. | Show “3 matches of 18” apart from “11 of 18 closed”. Hide empty result sections while filtering. Offer Clear filters without discarding the search or scope. If a number is hidden, offer to search across projects explicitly. |
| 2 | The order menu explains execution order in a tooltip. Dragging depends on sort and filters. Assignment feedback distinguishes notification from work beginning. See `route.tsx:478–486,814–825` and `actions.ts:134–139`. | Mark Sort as view only. Offer manual reordering only in the complete group in work order, including keyboard controls. Keep assignment, notification and execution distinct. Show “Assigned to Sol · queued” only when supported by the result. Preserve failures and a retry path. |

### Shared interaction rules

- **Search.** Trim whitespace. A whole query of #203 or 203 matches the Action number exactly. Exclude #2030 and references in descriptions. For words, require each word somewhere in the combined title and description, ignoring case. Explain a description match with a short excerpt. A result is identified by project and item ID, never just the displayed number.
- **Filters.** OR within a filter and AND across filters. Keep New + Active multi-selection. Show active project, group, owner, priority, status and attention filters as removable values. A status count uses the remaining filters and query, so a user can see what adding a status will reveal. Clear one filter, clear all filters, and clear search are separate actions. Reset never mutates work.
- **Buttons.** Give the most useful eligible next action a clear label. Distinguish Release hold from Resume work. Keep Move, Edit, Reopen, dependencies, release reports and other operations within reach. Explain unavailable actions in visible text. Do not rely on hover or color for meaning. Warn when a group move changes the owner, as in `route.tsx:427–445`.
- **Selection.** Select only visible results. Remove hidden selections when narrowing and announce the change. When projects differ, present eligible owners by project. Never silently reroute work to an agent with the same display name. Separate a group assignment from assigning a selection. Distinguish confirmed changes from skipped or failed items.
- **Continuity.** Keep typed text and focus on a failed save. When live updates move a result out of scope, explain why and retain the nearest row. Escape dismisses the topmost menu or detail and returns focus. Preserve current multi-select semantics and Escape support from `statusfilter.tsx:14–39` and `projectfilter.tsx:79–96`.

## Options

| Prototype | Interaction | Main advantage | Main trade-off |
|---|---|---|---|
| #63 A · Searchable list | Scope, search, filters and New above compact rows. Inline detail and a temporary bulk bar. | Fast known-item lookup, familiar grouping and efficient selection. Lowest integration cost. | Expanded rows move surrounding content. Repeated reviews may require more scrolling. |
| #64 B · Triage inbox | Saved views, a compact list and a persistent detail pane. Next and previous keep review moving. | Strongest for comparing blockers, dependencies and assignees in sequence. | Uses more width. Saved views and focus restoration need careful handling. Use a single page with Back on phones. |
| #65 C · Status board | Counted columns for the five statuses, grouped by project or owner. A card opens details. | Makes queues and uneven workloads visible. | Least dense for lookup and batch work. A column can imply that an invalid move is available. Only offer valid operations. Show one selected status on phones. |

## Decision

Use A as the baseline for evaluation. It directly addresses number lookup and bulk selection with the least disruption. Compare B on repeated review and C on finding bottlenecks. Select a default after hands-on review. Avoid committing to maintaining three production interfaces before seeing the results.

## Consequences

The three concepts share data and interaction rules. The preview can be removed independently. No change to the live UI, stored preferences, API, access rights or job scheduling is part of the prototype. Sample states cannot prove that live notifications or permission checks work.

## Plan

1. Developer+ builds the three views in `docs/prototypes/actions/index.html` in its own worktree. Use one resettable fictional dataset, independent links for A/B/C, a visible prototype label and no live writes. Include duplicate numbers, long names, hidden matches, mixed eligibility, a failed assignment and an empty result.
2. Compare each option with the same initial state and the tasks below. Record wrong selections, lost context, hidden controls and extra interactions. Record actual observations separately from design expectations.
3. For a selected design, map shared search and filter rules to `packages/web/src/actions/actions.ts`, pickers to `projectfilter.tsx` and `statusfilter.tsx`, and interaction and layout to `route.tsx` and `actions.css` in that directory. Preserve deep links in `packages/web/src/shell/nav.ts:130–140`. This is a future integration outline only.

| Comparison task | What to observe |
|---|---|
| Find #203, then 203, across two projects. | Both relevant items appear, #2030 is excluded and the intended project is obvious before opening. |
| Find words that occur only in a description. | The excerpt explains the hit without opening each row. |
| Combine New and Active, narrow to an owner and clear the owner. | Both statuses remain selected. Counts agree and no unrelated filter changes. |
| Inspect a blocked item, follow a dependency and return. | The reason, underlying status, query, scroll and focus remain clear. |
| Assign two eligible items and narrow the list during selection. | Hidden rows are excluded. Group ownership stays unchanged. Queued and started are distinguishable. |
| Repeat at 390 px and 1280 px with keyboard or touch. | No sideways toolbar hunt, clipped menus, mouse-only actions or inaccessible titles. |

## Risks and open questions

The highest-risk errors are acting on the wrong project, changing a group default unintentionally and interpreting a queued assignment as running. Reject a design that enables those errors even if it is faster. Whether sequential review or workload monitoring warrants a second view remains a user preference. The review covered the Actions UI and its navigation. It did not audit daemon authorization, external services or unrelated screens.
