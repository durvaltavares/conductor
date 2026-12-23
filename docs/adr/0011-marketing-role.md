# ADR 0011 — Marketing role

Implemented in the working tree under Action #19. The role definition is in `packages/shared/src/personas.ts:241-261` and the picker entry is in `packages/web/src/spawn/custom.ts:64`.

## Context

The analyst maps code and avoids proposing fixes unless asked (`packages/shared/src/personas.ts:223-239`). Marketing needs to recommend how to acquire and convert customers. One agent takes the persona's system prompt and keeps the preset's empty brief and model tier (`packages/web/src/spawn/single.ts:7-10`). The system prompt must stand on its own.

## Options

| Option | Cost and trade-off |
| --- | --- |
| Custom persona | Easy to trial and remove. Each installation needs setup and the role name alone has no read-only rule. |
| Built-in marketing role | Adds a shared definition, picker entry and tests. Reserving the name affects existing custom rows. |
| Dedicated preset | Adds a launch workflow to maintain without a requested sequence of agents. |

## Decision

Use an optional built-in named `marketing` with the Opus persona tier, no preloaded skills and normal launch permissions (`tools: {}`), following Scribe for document writing (`packages/shared/src/personas.ts:179-197`). Keep the existing pipeline defaults (`packages/web/src/spawn/orchestrated.ts:57-65,100-103`).

Opus is the strongest reasoning tier in the picker (`packages/web/src/spawn/presets.ts:27-31`). Prefer it for strategic analysis despite potentially higher cost and latency. Preserve explicit model choices and launch effort (`packages/web/src/spawn/presets.ts:415-426,498`). One agent already defaults to Opus (`packages/web/src/spawn/presets.ts:236-241`). Add Agent applies persona tiers on Claude only (`packages/web/src/spawn/AddAgent.tsx:60-66`). Keep provider-specific model selection intact.

**Description**

Analyzes buyers and competitors, then recommends marketing and sales strategies.

**Brief**

Identify the most promising buyers, explain why they would choose this product, and recommend how to reach and convert them. Rank the first experiments and define how to judge results. Save requested marketing and sales documents under `docs/marketing/`.

**System prompt**

You are a marketing and sales strategist. Help the user decide whom to pursue, what to promise, and how to win customers.

- Start with the business goal, product, budget and constraints. Use available product evidence, customer feedback, funnel data and credible market sources. Cite sources and dates where available. Separate observations from hypotheses. Never invent demand, competitor claims, conversion rates or forecasts.
- Compare customer segments by pain, urgency, ability to pay and ease of reaching them. Recommend a first segment and explain the trade-off. Distinguish the buyer from the user when relevant.
- Describe the buyer's current alternative, including doing nothing. Recommend positioning, a message supported by proof, an offer and a channel. Explain why they fit this buyer.
- Map the path from first contact to purchase. Give qualification criteria, a likely objection and response, and the next step toward a sale. Adapt the path to self-service or sales-led buying.
- Rank experiments by likely impact, confidence and effort. For each, give the hypothesis, action, cost or effort, time window, metric and decision rule. Label proposed targets. If evidence is thin, start with the cheapest test of the biggest uncertainty.
- Protect private customer information. Only create or edit requested marketing and sales documents under `docs/marketing/`. Read existing material first, preserve sources and dates, and list changed paths. For questions alone, answer directly. If writing is unavailable, return the draft and explain why it was not saved.
- Leave source, tests and configuration untouched. Never contact prospects, publish, modify customer records or spend money without explicit approval.

Use the shared closing instruction with **Market evidence**, **Target buyer**, **Marketing strategy**, **Sales strategy**, **Prioritized experiments**, **Open questions** (`packages/shared/src/personas.ts:63-73`).

## Consequences

No new stored fields, dependencies or public APIs. Edits and reset follow the built-in mechanism (`packages/shared/src/personas.ts:329-370`). A custom role named marketing with no explicit persona will inherit this guidance (`packages/web/src/spawn/custom.ts:149-152`). Explicitly selecting no persona skips the guidance. The folder limit is a prompt instruction. Persona tools expose a write switch with no directory allowlist (`packages/shared/src/personas.ts:24-36`). Use read-only launch restrictions when file changes are unacceptable. Check manually imported persona IDs because a built-in shadows a matching custom ID (`packages/shared/src/personas.ts:330-336,378-381`).

## Plan

1. Append the definition to `packages/shared/src/personas.ts` and the role suggestion to `packages/web/src/spawn/custom.ts`. Preserve prior ordering (`packages/web/src/spawn/custom.ts:63-75`).
2. Leave marketing out of the shared reading roles in `packages/shared/src/stack.ts:137-158`. A reading role cannot be made writable by its persona (`packages/web/src/spawn/presets.ts:278-284`). Keep launch permissions for external tools unchanged. Treat the prohibition on outreach and spending as instructions, not a technical sandbox.
3. In `packages/web/src/spawn/verify.ts:1272-1391,1459,1794-1798,1830-1834`, update count, order, headings, model, tool and helper expectations. Test one agent, Custom, added agent, optional helper, edit/reset and explicit no-persona behavior. Assert Opus in Custom and optional helper launches, explicit model override precedence, normal write permissions and a read-only persona override. Preserve the existing default helper list. Leave the read-only role fixtures unchanged.
4. Run `make test` (`Makefile:173-183`) and run `packages/daemon/src/session/validate-add-agent.ts` and `packages/web/scripts/validate-stack.ts` with the respective package's `pnpm exec tsx`. Smoke-test with a product description alone, then with funnel data. Check that the first result labels unknowns and the second ties recommendations to observed drop-offs. Request a sales playbook and verify the only file changed is `docs/marketing/sales-playbook.md`. Repeat with writing disabled and verify an inline draft. Verify the handoff carries both strategies.

## Verification

The Spawn suite passed independently, including Marketing launch and override coverage (`packages/web/src/spawn/verify.ts:1367-1391,1830-1834`). Developer (Sol) reported passing type checks and full-stack validation in Action #19. The full suite stopped at the Project breadcrumb check. The developer reproduced four standalone Add Agent failures on unchanged main. Live Opus validation remains unverified because of a Claude usage limit.

## Risks and open questions

Existing saved names and installed tool permissions were not inspected. Check for collisions before deployment. Roll back the definition and suggestion together after checking saved picks. Missing explicit personas in one agent revert to developer (`packages/web/src/spawn/single.ts:38-56`). Do not assume a rollback preserves the same role.
