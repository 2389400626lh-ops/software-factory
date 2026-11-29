# Phase 2 credential custody

[ADR-0014 condition 2](../decisions/0014-coordinator-workers.md#conditions) keeps upstream credentials on the coordinator. The [Phase 2 exit criteria](plan.md#phase-2-exit-criteria) also require injection tests for the sandbox. A worker intentionally holds its own host identity and lease access. Inside the sandbox, Git uses a lease-scoped session URL. The model and MCP egress gateways add their lease credentials outside the attempt container. An external Factory MCP client and the owner’s local browser are separate principals with their own capabilities.

**Exit status:** the matrix has open boundaries. The checks exercise recorded turns, synthetic credentials and fake upstreams on one machine. Real tailnet peers, production hosts, upstream providers and physical machine separation require separate verification.

## Custody matrix

Links in the evidence index open the test files and give the exact test names to search for. Source links give a searchable code fragment in the link title. **Not reachable** means the named source omits the credential at that boundary. The notes specify what is inferred. **Open** distinguishes an identified path from a gap in evidence. The next table resolves the individual output surfaces and names the inputs each test exercised. The browser column refers to a viewer of the factory, including preview and session traffic.

| Credential | Intentional custody | Sandbox environment, files, processes and network | Worker files, environment and arguments | Streams and stored outputs | Replica | Viewer browser |
| --- | --- | --- | --- | --- | --- | --- |
| Coordinator installation ID | Coordinator’s 0600 file in the user configuration directory, outside state. The store binds to a digest. This is distinct from the GitHub App installation number. [Identity storage][installation] | [Docker sandbox scan](#docker-sandbox-scan) | [Docker worker scan](#docker-worker-scan) of assignment, files and logs. **Open** for direct argv and env observation of this ID. | [Docker output scan](#docker-output-scan) | Not reachable through store binding. [Digest derivation][install-digest] supports the inference that the replica sees at most the digest. | [Docker output scan](#docker-output-scan) includes run detail. |
| GitHub App PEM and `clientSecret` | Coordinator Keychain or credential file. PEM signs App JWTs. GitHub receives the JWT. [App storage][app-store] [JWT assembly][app-jwt] | Not reachable through claim. Inferred from the token acquisition split in [gate][app-jwt] and [remote worker][worker-git]. Docker plants the installation token, leaving direct PEM and client-secret injection open. | Same claim exclusion. [Keychain adapter][app-keychain] passes serialized secrets through stdin. Coordinator-side argv for App storage is inferred. | [App creation redaction](#app-creation-redaction) covers JSON, inspect and printed lines. | Not reachable through commit sync. [App storage][app-store] stores material separately from [commit source][sync-source]. Inferred. | Not reachable through run projection. [App storage][app-store] and [run HTTP projection][run-http] support the inference. |
| GitHub App `webhookSecret` | Coordinator credential store and GitHub, which uses it to sign inbound webhooks. [App storage][app-store] | Same claim exclusion as App PEM. | Same claim and Keychain argv exclusions as App PEM. | [App creation redaction](#app-creation-redaction). Provider signature verification is a separate inbound boundary. | Same store exclusion as App PEM. | Same run projection exclusion as App PEM. |
| GitHub App JWT | Coordinator signs a short-lived JWT in memory and presents it to GitHub for an installation token. [App token provider][app-token-provider] | Not reachable through [App token provider][app-token-provider] and [remote worker][worker-git]. Inferred. | Same exclusion. Coordinator retains the issued installation token, whose custody is below. | Not reachable through [App token provider][app-token-provider] return value. Signing and scope are covered by [App JWT signing](#app-jwt-signing). Direct full-path injection remains open. | Not reachable through [App token provider][app-token-provider] and [commit source][sync-source], inferred. | Not reachable through [App token provider][app-token-provider] and [run HTTP projection][run-http], inferred. |
| GitHub App manifest code and state | Coordinator setup flow, operator’s authorization browser and GitHub. Code is exchanged during setup. [App manifest flow][app-flow] | Not reachable through [App manifest flow][app-flow] and [worker claim][worker-access], inferred. | Same exclusion. | [App manifest diagnostics](#app-manifest-diagnostics) covers refusal output. | Not reachable through [App manifest flow][app-flow] and [commit source][sync-source], inferred. | Intentional in the setup browser callback. The [App manifest flow][app-flow] receives it on a separate setup listener, inferred for viewer browsing. |
| GitHub installation token / `GITHUB_TOKEN` | Coordinator Git and GitHub API adapters, local git proxy and intended forge origin. [Git auth][git-auth] | [Docker sandbox scan](#docker-sandbox-scan), [Git and model lanes](#git-and-model-lanes) | [Docker custody scan](#docker-custody-scan) for upstream Git, [Cross-process isolation](#cross-process-isolation) for the forge API bearer. | [Docker output scan](#docker-output-scan), [Known credentials in prompts](#known-credentials-in-prompts), [Executor output and SSE](#executor-output-and-sse), [Resume archive](#resume-archive), [Structured output rejection](#structured-output-rejection). See [prompt input evidence](#output-surfaces) for registered and shaped values. | [Cross-process isolation](#cross-process-isolation) for the forge API bearer. Upstream Git exclusion from replicated lease records is inferred from [access references][access-record] and the coordinator state scan. | [Executor output and SSE](#executor-output-and-sse), [Cross-process isolation](#cross-process-isolation) scans run detail. |
| Git proxy session URL and secret | Coordinator git proxy, assigned worker and its own sandbox’s Git. [Worker lease access][worker-access] | Intentional in Git configuration and on the Git lane. [Docker sandbox scan](#docker-sandbox-scan) permits this run’s URL and [Git and model lanes](#git-and-model-lanes) checks scope. | [Docker worker scan](#docker-worker-scan) checks lease assignment and files. **Open** for a live argv and env scan of the URL itself. | [Docker output scan](#docker-output-scan), [Resume state baseline](#resume-state-baseline). [Structured output rejection](#structured-output-rejection). See [blackboard note evidence](#output-surfaces) for registered credentials and lease URLs. | Not reachable through persisted access records. [Access references][access-record] support the inference. Output replication inherits the scope of the text redaction checks below. | [Docker output scan](#docker-output-scan) includes run detail. See [blackboard note evidence](#output-surfaces). |
| Model provider API keys | Coordinator model proxy and intended model provider. [Model upstream client][model-proxy] | [Docker sandbox scan](#docker-sandbox-scan), [Git and model lanes](#git-and-model-lanes) | [Docker worker scan](#docker-worker-scan), [Cross-process isolation](#cross-process-isolation) | [Docker output scan](#docker-output-scan). See [prompt input evidence](#output-surfaces) for recognized values. Opaque, unregistered keys remain open. | [Cross-process isolation](#cross-process-isolation) | [Cross-process isolation](#cross-process-isolation) scans run detail. |
| Model proxy lease token (`sfrun_`) | Coordinator memory, data plane and assigned worker egress gateway or forwarder. Disk registry keeps a digest. [Worker lease access][worker-access] [Model lease digest][model-registry] | [Docker sandbox scan](#docker-sandbox-scan), [Git and model lanes](#git-and-model-lanes) | [Docker worker scan](#docker-worker-scan) verifies memory delivery and no retained token. **Open** for direct argv and env observation of this token. | [Docker output scan](#docker-output-scan). [Structured output rejection](#structured-output-rejection). See [prompt input evidence](#output-surfaces) for recognized values. | Not reachable through lease registry or access records. [Model lease digest][model-registry] and [access references][access-record] support this inference. | [Docker output scan](#docker-output-scan) includes run detail. |
| Broker vault master key (`mcp.vault_key`) | Coordinator Keychain or protected local secret store. Used by the broker to encrypt `vault.enc`. [Vault setup][vault-setup] | Not reachable through MCP capability handoff. The [broker setup][vault-setup] opens the key locally and the [worker grant][mcp-grant] carries lease access. Inferred. | Same handoff exclusion. [Keychain stdin](#keychain-stdin) covers the coordinator command. | Not reachable through audit projection. [Vault encryption][vault-encryption] and [broker error handling](#broker-error-handling) support the inference. | Not reachable through commit sync. [Vault setup][vault-setup] and [commit source][sync-source] keep the master key outside replicated state. Inferred. | Not reachable through the connection flow’s response. [Onboarding result][onboarding-result] exposes the grant outcome. Inferred. |
| OAuth refresh and exchanged access tokens | Coordinator broker, encrypted refresh and pending issuance state in `vault.enc`. The issuer receives the refresh token. The coordinator gateway and intended MCP upstream receive exchanged access. [Vault encryption][vault-encryption] [Broker listener][broker-listener] | [MCP credentials and lane](#mcp-credentials-and-lane) | Not reachable through [worker grant][mcp-grant]. The issued run JWT and public CA are separate. Inferred from composition and the MCP lane test. | [Broker error handling](#broker-error-handling), [Encrypted vault](#encrypted-vault). | Not reachable through commit sync. [Vault encryption][vault-encryption] persists to a local file outside the [commit source][sync-source]. Inferred. | Not reachable through [onboarding result][onboarding-result] or session grant. Inferred from the returned record. |
| OAuth PKCE verifier, state and device code | Coordinator’s in-flight onboarding and issuing authorization server. State also passes through the operator’s authorization browser. Device `user_code` is intentionally shown to the operator. [Onboarding exchange][oauth-exchange] | Not reachable through claim. [Onboarding exchange][oauth-exchange] and [worker grant][mcp-grant] support the inference. | Same claim exclusion. **Open** for direct argv observation of coordinator-side browser launch. | [Onboarding flow](#onboarding-flow) checks the normal exchanges and user-facing prompt. [Onboarding result][onboarding-result] makes persistence of the verifier and device code unreachable through the grant record, inferred. | Not reachable through [onboarding result][onboarding-result] and [commit source][sync-source]. Inferred. | State is intentional in the authorizing browser. Verifier and device code stay on [exchange][oauth-exchange] and polling paths, inferred. |
| MCP client, run and admin signing keys | Coordinator signs by purpose. Client key in secret store. Run and admin signer material held in coordinator memory. Public JWKS is published. [Signing keys][mcp-signers] | Not reachable through [worker grant][mcp-grant] or the broker JWKS route in [broker listener][broker-listener]. Inferred. | Same exclusion. | [Signer purposes](#signer-purposes). Private keys and emitted JWTs have distinct custody. | Not reachable through [signing keys][mcp-signers] and [commit source][sync-source]. Inferred. | Not reachable through broker JWKS route in [broker listener][broker-listener], which returns public keys. Inferred. |
| MCP gateway key file | Coordinator launch directory, 0600 `gateway-key.pem`, mounted read-only into coordinator gateway container. [Key creation][broker-listener] | Not reachable through the attempt’s MCP lane. Inferred from isolation of the [gateway mount][gateway-mount] and [MCP credentials and lane](#mcp-credentials-and-lane). | Not reachable through [worker grant][mcp-grant]. [Gateway launcher custody](#gateway-launcher-custody) observes only the mount path in the coordinator’s Docker command. | [Gateway launcher custody](#gateway-launcher-custody) scans subprocess output, live config and retained launcher state. **Open** for direct live gateway-container log injection. | Not reachable through commit sync. [Key creation][broker-listener] writes a launch file outside the [commit source][sync-source]. Inferred. | Not reachable through [outbound MCP authentication][worker-mcp]. Inferred from the separate launch and HTTP routes. |
| MCP gateway `SESSION_KEY` | Coordinator supervisor, launcher subprocess environment and gateway container environment. [Session key generation][gateway-session] | Not reachable through [gateway mount][gateway-mount] and attempt [MCP credentials and lane](#mcp-credentials-and-lane). Inferred. | Not reachable through [worker grant][mcp-grant]. [Gateway launcher custody](#gateway-launcher-custody) verifies coordinator env-name passthrough. | Not reachable through [gateway session generation][gateway-session] and [Docker launcher][gateway-mount]. Inferred for structured outputs. **Open** for gateway runtime logging. | Not reachable through [session key generation][gateway-session] and [commit source][sync-source]. Inferred. | Not reachable through the [MCP front][worker-mcp]. Inferred from session key being confined to the gateway launch. |
| MCP run JWT | Coordinator lease and data plane, assigned worker memory and its egress gateway, coordinator MCP front and gateway. [Worker lease access][worker-access] [MCP grant][mcp-grant] | [MCP credentials and lane](#mcp-credentials-and-lane) checks the token throughout the attempt and the responses. | [Worker MCP forwarding](#worker-mcp-forwarding). **Open** for a live worker argv and env scan with an MCP lease. | [MCP credentials and lane](#mcp-credentials-and-lane) scans stored and streamed artifacts exercised there. [MCP lease end](#mcp-lease-end) verifies scope by time. | Not reachable through [access references][access-record]. Inferred for replicated lease metadata. | Not reachable through [MCP grant][mcp-grant] and [worker MCP front][worker-mcp]. Inferred for viewer traffic. |
| MCP TLS front private keys | Coordinator and worker each generate their own TLS identity. The worker receives the coordinator’s public CA. [Coordinator TLS][coord-tls] [Worker TLS][worker-tls] | Not reachable through [MCP front][worker-mcp]; the attempt calls its egress gateway and uses neither private key. Inferred. | Intentional transient key file then in-memory TLS key for the worker’s own front. [Coordinator TLS][coord-tls] and [worker TLS][worker-tls] show that OpenSSL argv carries output paths. Inferred from command construction. | Not reachable through [worker TLS][worker-tls] and [coordinator TLS][coord-tls]. Inferred. | Not reachable through [commit source][sync-source] and the private file paths above. Inferred. | Not reachable through TLS handshakes. [Worker MCP forwarding](#worker-mcp-forwarding) exercises certificate pinning. |
| Factory MCP parent bearer | Coordinator issues over owner channel, keeps digest in local authority. Operator or external MCP client holds the bearer, optionally in a protected file. [Session issuance][sessions] | [Docker custody scan](#docker-custody-scan) | [Docker custody scan](#docker-custody-scan) checks assignment and files. **Open** for argv and env observation of this bearer. | [Docker custody scan](#docker-custody-scan). The [blackboard note evidence](#output-surfaces) covers the caller’s bearer in note text. | [Hashed MCP sessions](#hashed-mcp-sessions). [Local authority][session-authority] makes replication of the registry unreachable, inferred. | Not reachable through run detail and events in [Docker custody scan](#docker-custody-scan). Owner issuance is a separate route. |
| Narrowed Factory MCP child bearer | External child client receives its own expiring bearer. Coordinator limits scope, run and expiry and keeps a digest in the same local registry. [Session issuance][sessions] | [Docker custody scan](#docker-custody-scan) | [Docker custody scan](#docker-custody-scan) checks assignment and files. **Open** for argv and env observation. | [Docker custody scan](#docker-custody-scan), [Blackboard access](#blackboard-access). The [blackboard note evidence](#output-surfaces) covers the caller’s bearer in note text. | [Hashed MCP sessions](#hashed-mcp-sessions). Local registry exclusion inferred as for parent. | Same run detail and event boundary as parent. |
| Owner one-time login code | Coordinator memory, operator CLI link and local owner browser. Single use, 120 s. [Login sessions][login] | Not reachable through [login sessions][login] and [worker claim][worker-access]. Inferred. | [Cross-process isolation](#cross-process-isolation) | [Login errors](#login-errors) and [Cross-process isolation](#cross-process-isolation). CLI stdout intentionally prints the link once. | [Cross-process isolation](#cross-process-isolation) | Intentional in owner exchange. [Login sessions][login] bounds lifetime and consumes the code. Other browser routes do not issue the code by construction of [login routes][login-routes], inferred. |
| `factory_owner` cookie | Coordinator in-memory login sessions and local owner browser, 12 h server lifetime, HttpOnly and SameSite=Strict. [Login sessions][login] | [Preview cookies](#preview-cookies) checks HTTP and WebSocket app access. | [Cross-process isolation](#cross-process-isolation). Preview gate may receive the header and strips it before forwarding. | [Cross-process isolation](#cross-process-isolation) scans logs and run detail. | [Cross-process isolation](#cross-process-isolation) | Intentional for local owner. [Preview cookies](#preview-cookies) checks that preview responses cannot set it. |
| Tailnet enrollment auth key and OAuth client secret | Operator enroll environment, factory-net node process and control plane. [Node enrolment][tailnet] | Not reachable through Docker process env and network. [Sandbox environment filter][sandbox-env] and [Git and model lanes](#git-and-model-lanes) support inference for tsnet deployment. | Intentional on a worker it enrolls. **Open** for direct inspection on two machines. | Not reachable through enrolment result. [Node enrolment][tailnet] sanitizes OAuth errors. Inferred for factory outputs. | A replica node may enroll with its own input. The [commit source][sync-source] does not convey enrollment state, inferred. | Not reachable through [node enrolment][tailnet] or [run HTTP projection][run-http]. Inferred. |
| Tailnet node keys and TLS private key | Peer’s private tsnet state and the host serving TLS, including operator PEM mode. [Node enrolment][tailnet] [TLS front][tailnet-tls] | Same process and network exclusions as enrollment credentials. Inferred. | Worker peer holds its own keys. Remote node state is outside [worker claim][worker-access], inferred. | Not reachable through [node enrolment][tailnet] or [TLS front][tailnet-tls]. Inferred. | Replica peer holds its own keys. Other peers’ keys are outside [commit source][sync-source], inferred. | TLS front hands the browser a certificate, with the private key held by [TLS front][tailnet-tls], inferred. |
| HTTPS sync join token, device key and coordinator TLS key | Operator supplies the one-use, five-minute join token to enroll a replica. The coordinator keeps its digest in memory. Device private key held by that replica, coordinator TLS key held on the coordinator. [Device key][device-key] [Join handling][device-join] | Not reachable through [HTTPS worker refusal][https-workers] and [Git and model lanes](#git-and-model-lanes), inferred for replica HTTPS keys. | [HTTPS worker refusal][https-workers] omits worker routes by construction. [Docker worker scan](#docker-worker-scan) separately checks the fixture worker’s own device key stays in its private file. | Not reachable through [device key][device-key] and [join handling][device-join]. Inferred for these credential types. | Intentional for replica’s own key and initial join. [Replica viewer access](#replica-viewer-access) checks local HTTP authorization. | Not reachable from [device join][device-join] through run browsing. Inferred. |
| Slack app and bot bearers and ephemeral socket URL | Coordinator Slack integration; app and bot authenticate to intended Slack APIs. Socket Mode URL is used by coordinator’s Slack client. [Slack wiring][slack-settings] [Slack web API][slack-api] | Not reachable through the [worker claim][worker-access]. The claim supplies lease access and does not load [Slack settings][slack-settings]. Inferred for sandbox env, files, processes and network. | [Cross-process isolation](#cross-process-isolation) exercises a fake Socket Mode connection and scans both fixture argv and worker env/files. **Open** for the ephemeral URL in the worker scan. | [Slack card](#slack-card), [Cross-process isolation](#cross-process-isolation) | [Cross-process isolation](#cross-process-isolation) for both bearers. URL exclusion inferred from [Slack web API][slack-api] and [commit source][sync-source]. | [Cross-process isolation](#cross-process-isolation) scans run detail for both bearers. |
| Slack link code | Coordinator’s private link state keeps a digest. Requester receives the ephemeral Slack link and uses an authenticated browser to redeem it. [Slack linking][slack-links] | Not reachable through [Slack linking][slack-links] and [worker claim][worker-access], inferred. | Same claim exclusion. | [Slack linking](#slack-link-code) checks private state and the binding event. Intentional in the recipient’s Slack link. | Not reachable through [Slack linking][slack-links] and [commit source][sync-source], inferred. | Intentional for recipient. [Slack linking][slack-links] separates redemption from run browsing. Inferred. |
| Linear API key and inbound signing secrets for Linear, Sentry and PagerDuty | Coordinator adapters, intended provider for its API key or source signing secret. The relay forwards payload and signature. [Integration loading][integrations] | Not reachable through the [worker claim][worker-access]. [Coordinator integration loading][integrations] supplies the adapters separately. Inferred for sandbox env, files, processes and network. | [Cross-process isolation](#cross-process-isolation) configures all four secret values and exercises Sentry intake. | [Cross-process isolation](#cross-process-isolation) for logs, Slack body and run detail. Signature verification keeps the key local. [Inbound signatures][intake-sign] | [Cross-process isolation](#cross-process-isolation) | [Cross-process isolation](#cross-process-isolation) scans run detail. |
| Relay registration token (`relay.account_token`) | Operator and registration client, relay provider on registration. [Relay registration][relay-registration] | Not reachable through runtime polling. The [relay client][relay-pull] takes endpoint credentials for pull and ack. Inferred for the attempt. | Same registration-only inference. | [Relay registration](#relay-registration-test) checks the HTTP transport refusal. The [relay client][relay-pull] omits bearer from pull and ack, inferred. | Not reachable through [relay registration][relay-registration] and [commit source][sync-source], inferred. | Not reachable through [relay registration][relay-registration] and [run HTTP projection][run-http], inferred. |
| Relay endpoint Ed25519 private key (`relay.<source>.private_key`) | Coordinator per-source secret store; relay stores public key. [Endpoint key loading][relay-key] | Not reachable through [worker claim][worker-access] and [relay pull][relay-pull], inferred. | Same claim exclusion. | [Relay delivery](#relay-delivery). [Relay pull][relay-pull] creates signature headers from the key, inferred for key exclusion from delivery. | Not reachable through [endpoint key loading][relay-key] and [commit source][sync-source], inferred. | Not reachable through [relay pull][relay-pull] and [run HTTP projection][run-http], inferred. |
| Web Push VAPID private key | Coordinator secret store, signs JWTs for push endpoints. Browser receives public key. [VAPID setup][vapid] | Not reachable through [VAPID setup][vapid] and [worker claim][worker-access], inferred. | Same claim exclusion. | [Web Push delivery](#web-push-delivery). [People collection][people-collection] omits signer configuration, inferred for queue state. | Not reachable through [VAPID setup][vapid] and [commit source][sync-source], inferred. | [Push key route][push-routes] returns the public key, inferred from the response shape. |
| Web Push browser subscription `p256dh`, `auth` and endpoint | Subscribed browser and coordinator’s local `push-subscriptions.json`; service owns the subscription endpoint. [Push setup][push-setup] | Not reachable through [push setup][push-setup] and [worker claim][worker-access], inferred. | Same claim exclusion. | [Web Push delivery](#web-push-delivery) verifies decrypted contents. [People collection][people-collection] keeps subscription metadata out of the inbox job, inferred for the checkpoint. | Not reachable through [push setup][push-setup] and [commit source][sync-source], inferred. | Intentional for its own subscription. [Push key route][push-routes] returns the coordinator’s key, with subscription writes associated to the authenticated user. |
| Outbound webhook HMAC key | Coordinator secret store and the configured receiver’s verifier. Worker does not sign. [Webhook key setup][hook-key] | Not reachable through [hook setup][hook-key] and [worker claim][worker-access], inferred. | Same claim exclusion. | [Webhook delivery](#webhook-delivery), [People checkpoint](#people-checkpoint). [Webhook key shape](#webhook-key-shape) covers the Standard Webhooks base64 form. | Not reachable through [hook setup][hook-key] and [commit source][sync-source], inferred. | Not reachable through [hook setup][hook-key] and [run HTTP projection][run-http], inferred. |
| LLM Judge proxy bearer | Coordinator or standalone gate runner’s environment and intended judge proxy. [Judge config][judge-config] | Not reachable through normal [sandbox environment construction][sandbox-env], inferred. | Not reachable through [worker claim][worker-access], inferred. | [Judge transport](#judge-transport) checks rejection of non-loopback HTTP before a request. | Not reachable through [judge config][judge-config] and [commit source][sync-source], inferred. | Not reachable through [judge config][judge-config] and [run HTTP projection][run-http], inferred. |
| SSH pool credentials | Operator’s host-side SSH identity file. Worker or coordinator may own its connection identity. [SSH pool][ssh-pool] | Not reachable through SSH runner launch. [SSH runner][ssh-runner] defines isolated remote startup without forwarding SSH agent authority. Inferred. | Intentional for the host running SSH. **Open** for direct host observation using real peer credentials. | Not reachable through [SSH runner][ssh-runner] and [commit source][sync-source], inferred from dedicated transport. | Same commit exclusion. | Not reachable through [SSH pool][ssh-pool] and [run HTTP projection][run-http], inferred. |

## Output surfaces

A scan of a single sink proves the boundary for the values planted in that test. Identity, transport and output checks cover distinct edges. Commit sync can carry data already persisted in an event or a referenced blob.

| Surface | Boundary and evidence | Remaining exposure or gap |
| --- | --- | --- |
| Events and transcripts | [Docker output scan](#docker-output-scan) exercises upstream credentials and lease access. [Harness events](#harness-events) checks keys and values before event forwarding and transcript storage. | Open for unrecognized text on event paths outside the tested redaction boundaries. |
| Live session ring and viewer SSE | [Executor output and SSE](#executor-output-and-sse) checks stored transcript, ring tail and a viewer response with a registered credential. [Viewer event disclosure](#viewer-event-disclosure) checks identity binding visibility live and on replay. | Open for unregistered, opaque text reaching a session producer outside the tested path. |
| Context pack and briefing | The [factory up test](#configured-credentials) checks credentials acquired from the configured integration store and Git provider in a sibling assignment. The [coordinator test](#prompt-input-scrubbing) checks the pack and reservation title for registered and shaped credentials before dispatch. The [recorded remote worker](#prompt-input-scrubbing) checks the issue, context, briefing and live guidance as received by the harness. | The worker redacts recognized shapes without an upstream credential. [Known credentials in prompts](#known-credentials-in-prompts) verifies refusal when the executor recognizes a registered credential. |
| Triage, task lists and questions | [Collection][structured-collection] requests correction before storing output when redaction changes a JSON key, triage class, risk, profile or duplicate reference, task ID, dependency, parameter or label, or question choice. It redacts and keeps free-text summaries, task titles and bodies, and question prose. [Structured output rejection](#structured-output-rejection) covers all three formats. [Executor output and SSE](#executor-output-and-sse) also checks that a rejected task list produces no artifact. | Open for opaque, unregistered credentials outside recognized shapes. |
| Findings report | [Weekly findings](#weekly-findings) checks private work-item title and body against both report formats, with retained finding evidence. | Open for credential-bearing text in fields other than those plant points. |
| Resume state | [Resume archive](#resume-archive) scans decoded archive entries and restored files in a fresh sandbox for a registered forge credential. [Resume state baseline](#resume-state-baseline) covers a Git URL and a forge token shape. | Open for arbitrary unregistered credential values. The [state archive][archive-state] uses the attempt’s redactor. |
| Blackboard notes | The [Factory MCP note test](#blackboard-note-scrubbing) checks the stored event and sibling read for the caller’s bearer, both branches’ Git URLs, a model token, a registered credential and a GitHub token shape. [Blackboard access](#blackboard-access) covers ordinary text. | The [factory up test](#configured-credentials) checks registered integration and Git credentials on append. The Factory MCP test retries against the stored receipt after a coordinator restart and appends a fresh note with the surviving lease’s factory-net URL. Custom proxy URLs of opaque shape are recognized by value while the issuing dispatcher holds the lease. |
| People outbox and dead letters | [People checkpoint](#people-checkpoint) observes the pre-send and failed-delivery checkpoints, checks retained delivery IDs and lifecycle body, and scans for the webhook signing key and receiver diagnostic. [People collection][people-collection] queues typed jobs and keeps signing and subscription configuration in the sender. | Evidence gap for private text already present in a queued inbox item. [Webhook projection][webhook-projection] retains the machine-readable status reason and the [outbox][outbox] retains the body. The test uses the normal reason codes. |
| Logs and subprocess arguments | [Docker output scan](#docker-output-scan), [Cross-process isolation](#cross-process-isolation), [App creation redaction](#app-creation-redaction), [Keychain stdin](#keychain-stdin), [Gateway launcher custody](#gateway-launcher-custody). [Sandbox gateway launch][sandbox-gateway] sends route config through stdin. [Coordinator TLS][coord-tls] and [worker TLS][worker-tls] pass paths to OpenSSL. | Docker gateway and OpenSSL subprocess behavior is inferred where only code references are given. Open for per-provider diagnostics outside the tested fake paths. |
| Webhooks | [Webhook delivery](#webhook-delivery) verifies the wire signature and minimal lifecycle fields while scanning for the signing key and private event detail. [Webhook key shape](#webhook-key-shape) covers `whsec_` with at least 32 base64 characters, including `MY_whsec_<key>`, `whsec_<key>_old`, and `whsec_<key>===`. | Open for per-provider diagnostics outside the tested fake paths. |
| Slack | [Slack card](#slack-card) checks card and receipt against both Slack API bearers and the socket URL. [Cross-process isolation](#cross-process-isolation) checks fake Slack request bodies. | Slack link URL is intentionally delivered to the recipient. |
| Web Push | [Web Push delivery](#web-push-delivery) decrypts and checks the three identifiers the recipient receives. | Browser subscription and VAPID credentials remain in the intentional custody described above. |

## Evidence index

### Docker sandbox scan

`packages/redteam/test/phase2-credentials.test.ts:no box holds a model token, an upstream credential, the device key or the installation id`

The world scans sandbox environment, files and process observation. The scoped Git session URL is intentional. [Test](../../packages/redteam/test/phase2-credentials.test.ts)

### Git and model lanes

`packages/redteam/test/phase2-credentials.test.ts:the box's two lanes serve its own git session and the model API, and nothing else`

This includes positive controls at both fake upstreams. [Worker arguments][local-relay] hold the worker-side relay and model proxy origins to loopback. [Test](../../packages/redteam/test/phase2-credentials.test.ts)

### Docker worker scan

`packages/redteam/test/phase2-credentials.test.ts:the worker host is handed each lease's access and nothing of the coordinator's`

This scans claim responses, retained files and logs. The test models both roles on one machine. [Test](../../packages/redteam/test/phase2-credentials.test.ts)

### Docker output scan

`packages/redteam/test/phase2-credentials.test.ts:no secret is in any event, transcript, output, log or message to GitHub`

This scans the coordinator’s state and GitHub-bound output, with a positive control that the transcript was stored. [Test](../../packages/redteam/test/phase2-credentials.test.ts)

### Docker custody scan

`packages/redteam/test/exit-credentials.test.ts:a remote Docker attempt keeps issued Factory MCP bearers and the upstream Git credential out of the worker and sandbox`

The fixture issues and authenticates parent and child bearers, and the fake upstream Git server verifies the coordinator’s Git credential. The checks scan the box, assignment responses, worker state, coordinator state, events, run detail and logs. [Test](../../packages/redteam/test/exit-credentials.test.ts) [Fixture](../../packages/redteam/test/exit-credentials-world.ts)

### Cross-process isolation

`packages/cli/test/exit-credentials.test.ts:keeps provisioned credentials out of the running worker, its state, the replica and run detail`

This runs a fake forge and model, Slack Socket Mode and signed Sentry intake. The fake forge API and model provider observe the coordinator’s actual bearer and key. The Docker custody scan verifies the upstream Git credential because the cross-process Git stub strips it. It checks worker and coordinator argv on Linux and macOS, worker env and files, a physical SQLite replica, run detail, process logs and Slack request bodies. [Test](../../packages/cli/test/exit-credentials.test.ts)

### Known credentials in prompts

`packages/agent-stage/test/exit-credentials.test.ts:refuses a known forge credential in context pack text and briefing text before sending a turn` [Test](../../packages/agent-stage/test/exit-credentials.test.ts)

### Configured credentials

`packages/cli/test/up-credential-text.test.ts:factory up scrubs registered integration and freshly issued git credentials from notes and dispatched context` [Test](../../packages/cli/test/up-credential-text.test.ts)

### Prompt input scrubbing

`packages/cli/test/up-context-prompt.test.ts:scrubs registered credentials and shapes before dispatching the pack and briefing` [Coordinator test](../../packages/cli/test/up-context-prompt.test.ts)

`packages/agent-stage/test/executor.test.ts:scrubs credentials from a remote worker's issue, context, briefing and live turn` [Recorded worker test](../../packages/agent-stage/test/executor.test.ts)

### Executor output and SSE

`packages/agent-stage/test/exit-credentials.test.ts:rejects a credential-bearing task list and redacts the transcript, retained session and viewer SSE` [Test](../../packages/agent-stage/test/exit-credentials.test.ts)

### Structured output rejection

`packages/agent-stage/test/executor.test.ts:asks for a correction and stores no triage artifact with a ${spelling} credential in duplicateOf`

`packages/agent-stage/test/executor.test.ts:asks for a correction without exposing a credential in a decoded ${field} key`

`packages/agent-stage/test/executor.test.ts:stores the corrected task list after asking the agent to remove decoded credentials`

`packages/agent-stage/test/exit-credentials.test.ts:asks for correction for each credential spelling in ${format}`

The tests check literal and JSON-escaped credentials, including decoded keys. The exit test checks each scanner spelling independently for both triage and task lists. The collector identifies the file in its correction feedback and omits the credential. [Triage tests](../../packages/agent-stage/test/executor.test.ts) [Question test](../../packages/agent-stage/test/executor.test.ts) [Task test](../../packages/agent-stage/test/executor.test.ts) [Spelling coverage](../../packages/agent-stage/test/exit-credentials.test.ts)

### Webhook key shape

`packages/agent-stage/test/units.test.ts:detects a Standard Webhooks signing secret by its base64 shape`

`packages/agent-stage/test/units.test.ts:detects Standard Webhooks keys with ${context}`

The guard recognizes these forms in environment values and redacts them in outgoing text. The bare prefix, `whsec_example`, and a 31-character base64 run stay unchanged. [Shape tests](../../packages/agent-stage/test/units.test.ts)

### Judge transport

`packages/cli/test/gate.test.ts:reports a remote HTTP judge proxy as a configuration error before any request` [Test](../../packages/cli/test/gate.test.ts)

### Harness events

`packages/redteam/test/phase2-session-redaction.test.ts:control: the credential as a value in a tool call is redacted before onEvent and the transcript`

`packages/redteam/test/phase2-session-redaction.test.ts:RT4-01 (fixed): the credential as an object key in a tool call's input is redacted before onEvent, so the live stream, and the transcript`

`packages/agent-stage/test/units.test.ts:withholds the whole payload when a secret survives in its serialized form` [Value and key tests](../../packages/redteam/test/phase2-session-redaction.test.ts) [Withholding test](../../packages/agent-stage/test/units.test.ts)

### Resume archive

`packages/agent-stage/test/exit-credentials-resume.test.ts:scrubs registered forge credentials from the archive and restored harness state` [Test](../../packages/agent-stage/test/exit-credentials-resume.test.ts)

### Resume state baseline

`packages/agent-stage/test/units.test.ts:archives globbed and literal state files and restores them where the new session expects them` [Test](../../packages/agent-stage/test/units.test.ts)

### Weekly findings

`packages/ledger/test/exit-credentials.test.ts:keeps private work-item text out of both weekly report blobs while preserving finding evidence` [Test](../../packages/ledger/test/exit-credentials.test.ts)

### People checkpoint

`packages/cli/test/exit-credentials-people.test.ts:checkpoints webhook retries and dead letters without retaining the signing key or response body` [Test](../../packages/cli/test/exit-credentials-people.test.ts)

### Webhook delivery

`packages/notify/test/exit-credentials.test.ts:sends a verifiable signature and lifecycle fields without the key or private event detail` [Test](../../packages/notify/test/exit-credentials.test.ts)

### Slack card

`packages/slack/test/exit-credentials.test.ts:keeps Slack API bearers and the socket URL out of the posted card and its receipt` [Test](../../packages/slack/test/exit-credentials.test.ts)

### Slack link code

`packages/cli/test/up-people.test.ts:persists single-use Slack codes and failed redemptions, and records a self-binding` [Test](../../packages/cli/test/up-people.test.ts)

### Web Push delivery

`packages/notify/test/exit-credentials.test.ts:delivers only the three inbox identifiers to the registered push recipient` [Test](../../packages/notify/test/exit-credentials.test.ts)

### App creation redaction

`packages/github-app/test/redaction.test.ts:a created app's credentials never appear in JSON, inspect, or printed lines` [Test](../../packages/github-app/test/redaction.test.ts)

### App JWT signing

`packages/github-app/test/installations.test.ts:signs an RS256 JWT with backdated iat and a short expiry` [Test](../../packages/github-app/test/installations.test.ts)

### App manifest diagnostics

`packages/github-app/test/redaction.test.ts:errors never carry the manifest code or state` [Test](../../packages/github-app/test/redaction.test.ts)

### Keychain stdin

`packages/cli/test/exit-credentials-keychain.test.ts:writes the coordinator vault key to security stdin without putting it in argv or diagnostics` [Test](../../packages/cli/test/exit-credentials-keychain.test.ts)

### Gateway launcher custody

`packages/cli/test/exit-credentials-gateway.test.ts:passes the gateway session key to Docker by env name and confines the signing key to its read-only mount`

The production launcher runs in a subprocess with a fake Docker executable. The test observes arguments, environment and live staged config, then scans launcher output and remaining state for both keys. [Test](../../packages/cli/test/exit-credentials-gateway.test.ts)

### MCP credentials and lane

`packages/redteam/test/phase2-mcp.test.ts:the run JWT and the exchanged upstream tokens are nowhere in the box, and the lane gives none back` [Test](../../packages/redteam/test/phase2-mcp.test.ts)

### MCP lease end

`packages/redteam/test/phase2-mcp.test.ts:the gateway asks the broker every time, and past the lease's deadline an open session gets nothing`

`packages/redteam/test/phase2-mcp.test.ts:a token from an ended lease is refused, in an open session, at the gateway and at the broker` [Deadline and revocation tests](../../packages/redteam/test/phase2-mcp.test.ts)

### Worker MCP forwarding

`packages/cli/test/worker-mcp.test.ts:adds the lease's token outside the box and forwards only it, through the relay's /mcp`

`packages/cli/test/worker-mcp.test.ts:on the coordinator's host, forwards to the gateway's own front, pinned to its certificate` [Relay test](../../packages/cli/test/worker-mcp.test.ts) [TLS test](../../packages/cli/test/worker-mcp.test.ts)

### Encrypted vault

`packages/broker/test/durable.test.ts:authenticates the encrypted file with the injected Keychain key` [Test](../../packages/broker/test/durable.test.ts)

### Signer purposes

`packages/broker/test/durable.test.ts:denies cross-purpose signatures and tokens outside the registered cap`

`packages/broker/test/durable.test.ts:publishes only live public keys and drops the old signer at the overlap boundary` [Tests](../../packages/broker/test/durable.test.ts)

### Broker error handling

`packages/broker/test/review/credentials.test.ts:keeps provider diagnostic strings out of error details passed to the audit sink` [Test](../../packages/broker/test/review/credentials.test.ts)

### Onboarding flow

`packages/broker/test/oauth-onboarding.test.ts:connects using ${mode} and refreshes through the broker vault` for CIMD, DCR and device onboarding. [Tests](../../packages/broker/test/oauth-onboarding.test.ts)

### Hashed MCP sessions

`packages/factory-mcp/test/factory.test.ts:stores hashed bearers, survives restart and enforces every child boundary`

`packages/factory-mcp/test/session-route.test.ts:hands the client a protected config and revokes over the owner socket and solo loopback` [Registry test](../../packages/factory-mcp/test/factory.test.ts) [Protected config test](../../packages/factory-mcp/test/session-route.test.ts)

### Blackboard note scrubbing

`packages/factory-mcp/test/factory.test.ts:scrubs blackboard notes before storage and sibling reads and deduplicates after restart` [Test](../../packages/factory-mcp/test/factory.test.ts)

### Blackboard access

`packages/factory-mcp/test/factory.test.ts:lets each branch's session read the blackboard and append under its own lease, once per note` [Test](../../packages/factory-mcp/test/factory.test.ts)

### Login errors

`packages/cli/test/login.test.ts:never repeats a refusal's or an error's own text, which could carry login material` [Test](../../packages/cli/test/login.test.ts)

### Preview cookies

`packages/redteam/test/phase2-previews.test.ts:the owner's session cookie sent across ports, in every shape a browser or proxy sends it: the app never sees it`

`packages/redteam/test/phase2-previews.test.ts:the preview sets the owner's session cookie, over HTTP and on a WebSocket's 101: the browser never receives it` [Tests](../../packages/redteam/test/phase2-previews.test.ts)

### Viewer event disclosure

`packages/redteam/test/phase2-team.test.ts:a viewer's open event stream never carries an identity binding, live or replayed`

`packages/redteam/test/phase2-team.test.ts:a claim id replayed by another worker gets nothing of the first worker's lease` [Viewer test](../../packages/redteam/test/phase2-team.test.ts) [Claim test](../../packages/redteam/test/phase2-team.test.ts)

### Replica viewer access

`packages/redteam/test/phase2-team.test.ts:a local process gets nothing from a replica over loopback, with or without a forged header` [Test](../../packages/redteam/test/phase2-team.test.ts)

### Relay registration test

`packages/relay/test/relay.test.ts:refuses non-loopback HTTP before sending a registration credential` [Test](../../packages/relay/test/relay.test.ts)

### Relay delivery

`packages/relay/test/relay.test.ts:round trips original bytes, source and provider headers through a long poll`

`packages/redteam/test/phase2-relay.test.ts:a captured pull can't be sent again, as it was or changed` [Round trip](../../packages/relay/test/relay.test.ts) [Replay test](../../packages/redteam/test/phase2-relay.test.ts)

[installation]: ../../packages/cli/test/coordinator-identity.test.ts "packages/cli/test/coordinator-identity.test.ts:is 256 random bits, made once, 0600, and its key is a digest of it"
[install-digest]: ../../packages/cli/src/coordinator-identity.ts "Source: agentrail installation key v1"
[app-store]: ../../packages/github-app/src/store.ts "Source: c.webhookSecret.expose()"
[app-jwt]: ../../packages/cli/src/gate.ts "Source: privateKeyPem: full.value.privateKey.expose()"
[app-token-provider]: ../../packages/github/src/auth.ts "Source: function appTokenProvider("
[app-flow]: ../../packages/github-app/src/flow.ts "Source: manifestFormUrl(owner.value, state, host.value)"
[app-keychain]: ../../packages/github-app/src/store.ts "Source: const r = await security(["
[git-auth]: ../../packages/cli/src/gate.ts "Source: if (url.origin !== origin) return undefined;"
[local-relay]: ../../packages/cli/src/worker-args.ts "Source: loopbackHttpOrigin("
[worker-git]: ../../packages/cli/src/worker.ts "Source: gitCredential: async () => ({"
[worker-access]: ../../packages/cli/src/worker.ts "Source: const access: WorkerAttemptAccess = r.value.access;"
[access-record]: ../../packages/workflow/src/dispatch-records.ts "Source: git?: { sessionId: string; frozen: boolean }"
[sync-source]: ../../packages/cli/src/up-serve-workers.ts "Source: syncRoutes({ log, blobs, onPeer }), noWorkersOverHttps"
[run-http]: ../../packages/server/src/app.ts "Source: app.get(API_ROUTES.run,"
[model-proxy]: ../../packages/cli/src/up-model-proxy.ts "Source: guard.addCredential(upstream.apiKey)"
[model-registry]: ../../packages/model-proxy/src/registry.ts "Source: async issueLease("
[vault-setup]: ../../packages/cli/src/up-integrations.ts "Source: const vaultKey = await keptKey("
[vault-encryption]: ../../packages/broker/src/encrypted-vault.ts "Source: function openEncryptedVault("
[mcp-grant]: ../../packages/cli/src/up-mcp.ts "Source: return { token, expiresAt, authority, caPem: mcp.gateway.caPem }"
[onboarding-result]: ../../packages/broker/src/oauth-onboarding.ts "Source: await broker.connect("
[oauth-exchange]: ../../packages/broker/src/oauth-onboarding.ts "Source: const verifier = randomBytes(32)"
[mcp-signers]: ../../packages/cli/src/up-mcp.ts "Source: const [runKey, adminKey, gatewayKey]"
[broker-listener]: ../../packages/cli/src/up-mcp.ts "Source: return Response.json(runKeys.jwks())"
[gateway-mount]: ../../packages/cli/src/up-mcp-docker.ts "Source: launch.signingKey.target},readonly"
[gateway-session]: ../../packages/mcp-gateway/src/supervisor.ts "Source: const env = { SESSION_KEY: randomBytes(32)"
[worker-mcp]: ../../packages/cli/src/worker-mcp.ts "Source: function openWorkerMcp("
[coord-tls]: ../../packages/cli/src/up-mcp-http.ts "Source: function openMcpTlsFront("
[worker-tls]: ../../packages/cli/src/worker-mcp.ts "Source: function tlsIdentity("
[sessions]: ../../packages/factory-mcp/src/sessions.ts "Source: function factorySessions("
[session-authority]: ../../packages/factory-mcp/src/sessions.ts "Source: factory-mcp:sessions"
[login]: ../../packages/server/src/team.ts "Source: factory_owner"
[login-routes]: ../../packages/server/src/app.ts "Source: sessions.exchange("
[tailnet]: ../../go/factory-net/internal/node/node.go "Source: func Start(o Options)"
[tailnet-tls]: ../../go/factory-net/internal/api/expose_tls.go "Source: case TLSFiles:"
[device-key]: ../../packages/sync/src/device.ts "Source: function deviceKey("
[device-join]: ../../packages/directory/src/nodes.ts "Source: pending.set(digest(token),"
[https-workers]: ../../packages/cli/src/up-serve-workers.ts "Source: const noWorkersOverHttps: SyncRoutes"
[integrations]: ../../packages/cli/src/up-integrations.ts "Source: sourceSecrets.push({ sourceId: id, secrets: lines })"
[slack-settings]: ../../packages/cli/src/up-integrations.ts "Source: slack.app_token"
[slack-api]: ../../packages/slack/src/web-api.ts "Source: function slackWebApi("
[slack-links]: ../../packages/cli/src/up-people-links.ts "Source: const key = linkCodeDigest(code);"
[intake-sign]: ../../packages/intake/src/push/signature.ts "Source: for (const secret of source.secrets)"
[relay-registration]: ../../packages/relay/src/client.ts "Source: function registerEndpoint("
[relay-key]: ../../packages/cli/src/up-integrations.ts "Source: relay.${sourceId}.private_key"
[relay-pull]: ../../packages/relay/src/client.ts "Source: function relayClient("
[vapid]: ../../packages/cli/src/up-integrations.ts "Source: push.vapid_key"
[push-setup]: ../../packages/cli/src/up-people.ts "Source: subscriptions: createFilePushSubscriptions("
[push-routes]: ../../packages/server/src/push-routes.ts "Source: app.get(TEAM_API_ROUTES.pushKey,"
[hook-key]: ../../packages/cli/src/up-integrations.ts "Source: const name = `webhook.${id}.secret"
[judge-config]: ../../packages/cli/src/gate.ts "Source: function judgeFrom("
[sandbox-env]: ../../packages/agent-stage/src/executor.ts "Source: const leaked = this.guard.checkEnv(env);"
[ssh-pool]: ../../packages/cli/src/up-ssh.ts "Source: function sshPool("
[ssh-runner]: ../../packages/sandbox/src/ssh.ts "Source: function sshConnectionArgs("
[structured-collection]: ../../packages/agent-stage/src/executor.ts "Source: const parseStructured = ("
[archive-state]: ../../packages/agent-stage/src/resume-state.ts "Source: function redactState("
[people-collection]: ../../packages/cli/src/up-people-collection.ts "Source: export type Job ="
[webhook-projection]: ../../packages/notify/src/webhook.ts "Source: function runWebhookDelivery("
[outbox]: ../../packages/cli/src/up-people-outbox.ts "Source: state.deadLetters.push({"
[sandbox-gateway]: ../../packages/sandbox/src/gateway.ts "Source: function startConfigured("
