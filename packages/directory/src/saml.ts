import { createPublicKey, type KeyLike, verify } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { DOMParser, type Element } from "@xmldom/xmldom";
import { SignedXml } from "xml-crypto";
import { type LoginContext, type LoginResult, requireSso, transactions } from "./sso.ts";

const assertion = "urn:oasis:names:tc:SAML:2.0:assertion",
  protocol = "urn:oasis:names:tc:SAML:2.0:protocol";
const ds = "http://www.w3.org/2000/09/xmldsig#",
  more = "http://www.w3.org/2001/04/xmldsig-more#";
const exclusive = "http://www.w3.org/2001/10/xml-exc-c14n#",
  sha256 = "http://www.w3.org/2001/04/xmlenc#sha256";
const persistent = "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent";
export type SamlConnection = {
  issuer: string;
  spEntityId: string;
  destination: string;
  acs: string;
  publicKey: string;
  selector: { kind: "nameId" } | { kind: "attribute"; immutableName: string };
  groupsAttribute?: string;
  /** Atomic insert-if-absent, scoped to this connection and retained through expiry. */
  consumeAssertion: (id: string, expiresAt: number) => Promise<boolean>;
};
const escapeXml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
function parse(xml: string) {
  requireSso(xml.length < 1024 * 1024 && !/<!DOCTYPE|<!ENTITY|<!--/i.test(xml));
  const root = new DOMParser({
    onError: () => {
      throw Error("Invalid XML");
    },
  }).parseFromString(xml, "application/xml").documentElement;
  requireSso(root);
  return root;
}
function children(node: Element, name: string, ns = assertion) {
  return Array.from(node.childNodes).filter(
    (n): n is Element =>
      n.nodeType === 1 && (n as Element).namespaceURI === ns && (n as Element).localName === name,
  );
}
function one(node: Element, name: string, ns = assertion) {
  const els = children(node, name, ns);
  requireSso(els.length === 1 && els[0]);
  return els[0];
}
function value(el: Element) {
  requireSso(el.childNodes.length === 1 && el.firstChild?.nodeType === 3 && el.textContent);
  return el.textContent;
}
function instant(el: Element, attr: string) {
  const s = el.getAttribute(attr);
  requireSso(s && /^\d{4}-\d\d-\d\dT.+Z$/.test(s));
  const ms = Date.parse(s);
  requireSso(Number.isFinite(ms));
  return ms;
}
class EcdsaVerifier {
  getAlgorithmName() {
    return `${more}ecdsa-sha256`;
  }
  getSignature(): string {
    throw Error("Verification only");
  }
  verifySignature(material: string, key: KeyLike, signature: string) {
    return verify(
      "sha256",
      Buffer.from(material),
      { key: createPublicKey(key), dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64"),
    );
  }
}

function signedAssertion(xml: string, response: Element, publicKey: string) {
  const raw = one(response, "Assertion"),
    signature = one(raw, "Signature", ds),
    id = raw.getAttribute("ID");
  requireSso(
    id &&
      /^[A-Za-z_][\w.-]*$/.test(id) &&
      response.getElementsByTagNameNS(assertion, "Assertion").length === 1 &&
      response.getElementsByTagNameNS(ds, "Signature").length === 1,
  );
  const ids = new Set<string>();
  for (const el of [response, ...Array.from(response.getElementsByTagName("*"))]) {
    for (const a of Array.from(el.attributes))
      if (a.localName?.toLowerCase() === "id") {
        requireSso(!ids.has(a.value));
        ids.add(a.value);
      }
  }
  const info = one(signature, "SignedInfo", ds),
    ref = one(info, "Reference", ds);
  const alg = one(info, "SignatureMethod", ds).getAttribute("Algorithm");
  const keyType = createPublicKey(publicKey).asymmetricKeyType;
  requireSso(
    (alg === `${more}rsa-sha256` && keyType === "rsa") ||
      (alg === `${more}ecdsa-sha256` && keyType === "ec"),
  );
  requireSso(
    one(info, "CanonicalizationMethod", ds).getAttribute("Algorithm") === exclusive &&
      ref.getAttribute("URI") === `#${id}` &&
      one(ref, "DigestMethod", ds).getAttribute("Algorithm") === sha256,
  );
  const transforms = children(one(ref, "Transforms", ds), "Transform", ds).map((el) =>
    el.getAttribute("Algorithm"),
  );
  requireSso(
    transforms.length === 2 &&
      transforms[0] === `${ds}enveloped-signature` &&
      transforms[1] === exclusive,
  );
  const verifier = new SignedXml({ publicCert: publicKey, getCertFromKeyInfo: () => null });
  verifier.SignatureAlgorithms[`${more}ecdsa-sha256`] = EcdsaVerifier;
  verifier.loadSignature(signature.toString());
  requireSso(verifier.checkSignature(xml));
  const signed = verifier.getSignedReferences();
  requireSso(signed.length === 1 && signed[0]);
  const authenticated = parse(signed[0]);
  requireSso(
    authenticated.localName === "Assertion" &&
      authenticated.namespaceURI === assertion &&
      authenticated.getAttribute("ID") === id,
  );
  return authenticated;
}

export function samlAdapter(config: SamlConnection, now = Date.now) {
  if (config.selector.kind === "attribute")
    requireSso(
      config.selector.immutableName &&
        !/email|(^|[:/.])mail$|0\.9\.2342\.19200300\.100\.1\.3$/i.test(
          config.selector.immutableName,
        ),
    );
  requireSso(
    new URL(config.destination).protocol === "https:" && new URL(config.acs).protocol === "https:",
  );
  const requests = transactions<{ context: LoginContext; started: number }>(now);
  return {
    start(context: LoginContext) {
      const id = requests.put({ context, started: now() });
      const xml = `<p:AuthnRequest xmlns:p="${protocol}" xmlns:s="${assertion}" ID="${id}" Version="2.0" IssueInstant="${new Date(now()).toISOString()}" Destination="${escapeXml(config.destination)}" AssertionConsumerServiceURL="${escapeXml(config.acs)}" ForceAuthn="${Boolean(context.link)}"><s:Issuer>${escapeXml(config.spEntityId)}</s:Issuer></p:AuthnRequest>`;
      const url = new URL(config.destination);
      url.searchParams.set("SAMLRequest", deflateRawSync(xml).toString("base64"));
      return url.href;
    },
    async complete(xml: string, browserId: string): Promise<LoginResult> {
      const response = parse(xml),
        requestId = response.getAttribute("InResponseTo");
      requireSso(
        requestId &&
          response.namespaceURI === protocol &&
          response.localName === "Response" &&
          response.getAttribute("Destination") === config.acs &&
          one(one(response, "Status", protocol), "StatusCode", protocol).getAttribute("Value") ===
            "urn:oasis:names:tc:SAML:2.0:status:Success",
      );
      const { context, started } = requests.consume(requestId, browserId);
      const a = signedAssertion(xml, response, config.publicKey),
        subject = one(a, "Subject"),
        conf = one(subject, "SubjectConfirmation"),
        data = one(conf, "SubjectConfirmationData"),
        conditions = one(a, "Conditions");
      requireSso(
        value(one(a, "Issuer")) === config.issuer &&
          conf.getAttribute("Method") === "urn:oasis:names:tc:SAML:2.0:cm:bearer" &&
          data.getAttribute("Recipient") === config.acs &&
          data.getAttribute("InResponseTo") === requestId,
      );
      requireSso(
        value(one(one(conditions, "AudienceRestriction"), "Audience")) === config.spEntityId,
      );
      const authn = one(a, "AuthnStatement");
      const authenticatedAt = instant(authn, "AuthnInstant");
      const time = now(),
        checkedAt = instant(a, "IssueInstant"),
        expiresAt = Math.min(
          instant(data, "NotOnOrAfter"),
          instant(conditions, "NotOnOrAfter"),
          authn.hasAttribute("SessionNotOnOrAfter")
            ? instant(authn, "SessionNotOnOrAfter")
            : Infinity,
        );
      requireSso(
        time + 60_000 >= checkedAt &&
          time >= authenticatedAt &&
          time < expiresAt &&
          [data, conditions].every(
            (n) => !n.hasAttribute("NotBefore") || time + 60_000 >= instant(n, "NotBefore"),
          ),
      );
      if (context.link) {
        requireSso(authenticatedAt >= Math.floor(started / 1000) * 1000 && authenticatedAt <= time);
      }
      const attrs = new Map<string, string[]>();
      for (const stmt of children(a, "AttributeStatement"))
        for (const attr of children(stmt, "Attribute")) {
          const name = attr.getAttribute("Name");
          requireSso(name && !attrs.has(name));
          attrs.set(name, children(attr, "AttributeValue").map(value));
        }
      function selector() {
        if (config.selector.kind === "attribute") {
          const name = config.selector.immutableName,
            vals = attrs.get(name);
          requireSso(vals?.length === 1 && vals[0] && !vals[0].includes("@"));
          return { kind: "attribute", name, value: vals[0] } as const;
        }
        const n = one(subject, "NameID");
        requireSso(
          n.getAttribute("Format") === persistent &&
            (!n.hasAttribute("NameQualifier") ||
              n.getAttribute("NameQualifier") === config.issuer) &&
            (!n.hasAttribute("SPNameQualifier") ||
              n.getAttribute("SPNameQualifier") === config.spEntityId),
        );
        const id = value(n);
        requireSso(!id.includes("@"));
        return { kind: "nameId", format: "persistent", value: id } as const;
      }
      const identity = {
        kind: "saml",
        issuer: config.issuer,
        spEntityId: config.spEntityId,
        subject: selector(),
      } as const;
      const id = a.getAttribute("ID");
      requireSso(id && (await config.consumeAssertion(id, expiresAt)));
      return {
        context,
        proof: {
          identity,
          groups: attrs.get(config.groupsAttribute ?? "") ?? [],
          checkedAt: Math.min(time, checkedAt),
          expiresAt,
        },
      };
    },
  };
}
