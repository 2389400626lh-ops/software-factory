import { isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";

export interface PoolTemplate {
  namespace: string;
  cellId: string;
  region: string;
  runtimeClassName: "gvisor" | "kata";
  image: string;
  forwarderImage?: string;
  relayIp: string;
  relayPort: number;
}

export function validateTemplate(t: PoolTemplate) {
  if (!t.namespace || !t.cellId || !t.region || !["gvisor", "kata"].includes(t.runtimeClassName))
    throw new Error("Invalid pool identity or runtime class");
  if (
    !isIPv4(t.relayIp) ||
    !Number.isInteger(t.relayPort) ||
    t.relayPort < 1 ||
    t.relayPort > 65535 ||
    t.relayPort === 53
  )
    throw new Error("A non-DNS relay ClusterIP endpoint is required");
  for (const image of [t.image, ...(t.forwarderImage === undefined ? [] : [t.forwarderImage])])
    if (!/^\S+@sha256:[0-9a-f]{64}$/.test(image))
      throw new Error("Require an immutable approved image");
}

// Install in a dedicated workload namespace. Kubernetes policies are additive:
// the deployment must grant no other egress in this namespace. The qualified
// CNI must enforce this ClusterIP before service DNAT and prevent IP spoofing.
export function networkPolicy(t: PoolTemplate) {
  validateTemplate(t);
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "sandbox-egress", namespace: t.namespace },
    spec: {
      podSelector: {},
      policyTypes: ["Ingress", "Egress"],
      ingress: [],
      egress: [
        {
          to: [{ ipBlock: { cidr: t.relayIp + "/32" } }],
          ports: [{ protocol: "TCP", port: t.relayPort }],
        },
      ],
    },
  };
}

export function workloadPod(t: PoolTemplate, name: string, pvc: string) {
  validateTemplate(t);
  const securityContext = {
    allowPrivilegeEscalation: false,
    privileged: false,
    runAsNonRoot: true,
    capabilities: { drop: ["ALL"] },
  };
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name, namespace: t.namespace },
    spec: {
      runtimeClassName: t.runtimeClassName,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      shareProcessNamespace: false,
      volumes: [{ name: "workspace", persistentVolumeClaim: { claimName: pvc } }],
      containers: [
        {
          name: "workload",
          image: t.image,
          securityContext,
          volumeMounts: [{ name: "workspace", mountPath: "/workspace" }],
        },
        ...(t.forwarderImage
          ? [
              {
                name: "byte-forwarder",
                image: t.forwarderImage,
                securityContext,
                args: [t.relayIp, String(t.relayPort)],
              },
            ]
          : []),
      ],
    },
  };
}
/** CSI provisions a separate writable PVC for each pod. A bound PVC's
 * dataSource is immutable, so restore creates a new pod and PVC together. */
export function workspacePvc(t: PoolTemplate, podName: string, snapshotName?: string) {
  return {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: { name: podName + "-workspace", namespace: t.namespace },
    spec: {
      accessModes: ["ReadWriteOncePod"],
      resources: { requests: { storage: "1Gi" } },
      ...(snapshotName && {
        dataSource: {
          apiGroup: "snapshot.storage.k8s.io",
          kind: "VolumeSnapshot",
          name: snapshotName,
        },
      }),
    },
  };
}

export type WorkloadPod = ReturnType<typeof workloadPod>;

// Keep the CEL policy and simulator checks paired. The namespace's controller
// is the only principal permitted to create pods, PVCs, and policies.
export function admissionPolicy(t: PoolTemplate) {
  validateTemplate(t);
  const workload = JSON.stringify(t.image);
  const forwarder = t.forwarderImage
    ? ` || (c.name == 'byte-forwarder' && c.image == ${JSON.stringify(t.forwarderImage)} && c.args == ${JSON.stringify([t.relayIp, String(t.relayPort)])} && (!has(c.volumeMounts) || size(c.volumeMounts) == 0))`
    : "";
  const requirements = [
    `has(object.spec.runtimeClassName) && object.spec.runtimeClassName == ${JSON.stringify(t.runtimeClassName)}`,
    "has(object.spec.automountServiceAccountToken) && !object.spec.automountServiceAccountToken",
    ...["hostNetwork", "hostPID", "hostIPC", "shareProcessNamespace"].map(
      (k) => `!has(object.spec.${k}) || !object.spec.${k}`,
    ),
    ...["initContainers", "ephemeralContainers", "imagePullSecrets"].map(
      (k) => `!has(object.spec.${k}) || size(object.spec.${k}) == 0`,
    ),
    "has(object.spec.volumes) && size(object.spec.volumes) == 1 && object.spec.volumes.all(v, v.name == 'workspace' && has(v.persistentVolumeClaim) && v.persistentVolumeClaim.claimName == object.metadata.name + '-workspace')",
    `object.spec.containers.exists(c, c.name == 'workload') && object.spec.containers.all(c, (c.name == 'workload' && c.image == ${workload} && !has(c.args))${forwarder})`,
    "object.spec.enableServiceLinks == false && object.spec.containers.all(c, !has(c.command) && !has(c.lifecycle))",
    "object.spec.containers.all(c, !has(c.env) && !has(c.envFrom) && !has(c.volumeDevices) && has(c.securityContext) && has(c.securityContext.allowPrivilegeEscalation) && !c.securityContext.allowPrivilegeEscalation && (!has(c.securityContext.privileged) || !c.securityContext.privileged) && c.securityContext.runAsNonRoot == true && c.securityContext.capabilities.drop.exists(d, d == 'ALL') && !has(c.securityContext.capabilities.add))",
  ];
  return {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicy",
    metadata: { name: "sandbox-" + t.namespace },
    spec: {
      failurePolicy: "Fail",
      matchConstraints: {
        resourceRules: [
          {
            apiGroups: [""],
            apiVersions: ["v1"],
            operations: ["CREATE", "UPDATE"],
            resources: ["pods", "pods/ephemeralcontainers"],
          },
        ],
      },
      matchConditions: [
        {
          name: "workload-namespace",
          expression: `request.namespace == ${JSON.stringify(t.namespace)}`,
        },
      ],
      validations: requirements.map((expression) => ({ expression })),
    },
  };
}

export function admissionBinding(t: PoolTemplate) {
  const name = admissionPolicy(t).metadata.name;
  return {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicyBinding",
    metadata: { name },
    spec: { policyName: name, validationActions: ["Deny"] },
  };
}

// The simulator accepts the exact generated spec, with no injection points.
export function admitPod(t: PoolTemplate, pod: WorkloadPod) {
  const expected = workloadPod(t, pod.metadata.name, pod.metadata.name + "-workspace");
  if (pod.metadata.namespace !== t.namespace || !isDeepStrictEqual(pod.spec, expected.spec))
    throw new Error("Pod fails sandbox admission");
}
