# Mobile store metadata

## Listing draft

| Field | App Store Connect | Google Play Console |
| --- | --- | --- |
| App name | AgentRail Factory | AgentRail Factory |
| Subtitle / short description | Review software changes | Review diffs and verification evidence, then decide from your phone. |
| Primary category | Developer Tools | Tools |
| Search keywords | approval,diff,code review,verification,workflow,developer,automation | Use relevant terms in the description. Play has no separate keyword field. |
| Support | `https://example.invalid/support` | `https://example.invalid/support` and `support@example.invalid` |
| Privacy policy | `https://example.invalid/privacy` | `https://example.invalid/privacy` |

Replace the support and privacy placeholders with reachable public URLs. [Apple categories](https://developer.apple.com/app-store/categories/) · [Play categories](https://support.google.com/googleplay/android-developer/answer/9859673)

**Full description for both stores**

AgentRail Factory lets authorized reviewers make decisions on software changes from their phones. Sign in to your AgentRail Factory workspace to see runs waiting for your review.

Open a run to inspect its proposed diff and the evidence from verification gates. When your workspace policy allows mobile decisions, approve the change, request revisions, or reject it. For high-risk changes, continue the review in the web app.

Enable notifications to learn when a run needs your review. Tap a notification to open the run and see its current state. AgentRail Factory requires access to a hosted workspace.

## Screenshot matrix

Capture this set on each phone layout using the seeded demo workspace. Use release UI and synthetic data.

| Device class | Capture size | Screens |
| --- | --- | --- |
| iPhone 6.7-inch, Dynamic Island | 1290 × 2796 portrait, such as iPhone 15 Pro Max | 1–5 |
| iPhone 6.5-inch | 1242 × 2688 portrait, such as iPhone 11 Pro Max | 1–5 |
| Android phone 16:9 class | 1080 × 1920 portrait (9:16) | 1–5 |
| Android phone 9:19.5 | 1080 × 2340 portrait | 1–5 |

1. **Inbox** with the demo workspace selected and pending runs visible.
2. **Diff** showing the changed file and a readable added/removed hunk.
3. **Evidence** showing verification gate outcomes and the evidence list.
4. **Approve** showing an eligible low-risk decision on the run.
5. **High-risk review** showing the **Review & Approve in Web App** handoff.

Export opaque PNGs. Upload the iPhone captures to the corresponding App Store Connect Media Manager slots and check the current required display sizes. Upload a consistent Android set in phone screenshots (2–8 accepted), with at least four 1080 × 1920 captures for Play's portrait recommendation. Keep the taller set for verifying UI coverage and use it where the console accepts it. Review the cropped/scaled listing previews before publishing. [Apple screenshot specifications](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/) · [Play preview assets](https://support.google.com/googleplay/android-developer/answer/9866151)

## App Privacy and Data Safety

Use this draft to complete the questionnaires against the final build and its hosted deployment. Mark the account email, user ID, and native push device token as linked to the user for App Functionality only on Apple. On Play, select App functionality for these data types, and Account management where applicable to sign-in and session management.

| Data | Apple App Privacy | Google Play Data Safety | Handling |
| --- | --- | --- | --- |
| Account email | Contact Info → Email Address. Collected, linked, App Functionality, no tracking. | Personal info → Email address. Collected, required, App functionality and Account management. | Used for hosted sign-in. |
| Account user ID | Identifiers → User ID. Collected, linked, App Functionality, no tracking. | Personal info → User IDs. Collected, required, App functionality and Account management. | Used for workspace access and reviewer attribution. |
| Push device token and app installation identifier | Identifiers → Device ID. Collected, linked, App Functionality, no tracking. | Device or other IDs. Collected, App functionality. Push token is optional via notification permission. App installation ID is required for mobile sessions. | Hosted service binds them to the user/device session. APNs and FCM process native tokens for delivery. |
| Review decisions and optional written comments | Usage Data → Product Interaction and User Content → Other User Content, as applicable. Linked, App Functionality, no tracking. | App activity → App interactions and Other user-generated content, as applicable. Collected when submitted, App functionality. | Hosted records bind the decision and comment to the signed-in reviewer and reviewed artifact. |

- **Tracking and advertising** · No tracking, data broker sharing, or third-party advertising SDKs. Mark Play data sharing as No for the listed data where processing is limited to the service-provider exemption, including notification delivery by APNs and FCM. Verify the exemption and any SDK collection against the final deployment.
- **Push and transport** · HTTPS protects data in transit. Push contains opaque workspace/run/approval identifiers and generic alert text. Push payloads contain zero code or diff content. The signed-in app retrieves review content from the hosted service under workspace access controls.
- **Credential storage** · iOS Keychain and Android Keystore-backed encryption protect stored session credentials via Expo SecureStore. Hosted authentication and notification credentials have their own server-side lifecycle.
- **Retention and deletion** · Verify deployed data retention and complete the stores' account deletion requirements for any supported account creation flow before public submission. Publish the working privacy policy and deletion entry points and confirm access from the release build.

[Apple App Privacy](https://developer.apple.com/app-store/app-privacy-details/) · [Google Play Data Safety](https://support.google.com/googleplay/android-developer/answer/10787469) · [Google Play account deletion](https://support.google.com/googleplay/android-developer/answer/13327111)

## App Review Notes

Paste this into App Store Connect **App Review Information** or **Beta App Review Information**, and Play Console **App content → App access**. Enter the actual account only in the stores' designated credential fields. Keep credentials out of git and listing text.

> Sign in with the demo credentials in the review access fields. Select **App Review Demo Workspace** if it is not already selected. The sample changes and verification evidence are available immediately. No GitHub account or model API key is needed.
>
> In **Inbox**, open **[pending low-risk demo run title]**. Open **Diff** to see the proposed changes and **Evidence** to inspect the verification results. Tap **Approve** and confirm the run status. This account is an eligible reviewer who did not author the change. Available actions depend on workspace policy, reviewer eligibility, and the current artifact. Open the current diff first when a medium-risk review requires it.
>
> Open **[high-risk demo run title]** and tap **Review & Approve in Web App**. The browser may ask you to sign in with the same credentials. High-risk decisions are web-only and still require an eligible reviewer. Use the low-risk run for the end-to-end mobile approval.
>
> Notifications are optional. If you need another pending sample or help accessing the demo, contact **[review contact]**.
