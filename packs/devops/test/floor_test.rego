package main_test

import data.main.deny
import rego.v1

digest := "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
provider := {"full_name": "registry.terraform.io/example/cloud", "version_constraint": "1.2.3"}
pin := {"version": "1.2.3", "digest": digest}
module_pin := object.union(pin, {"source": "example/cloud/network"})
locks := {"providers": {provider.full_name: pin}, "modules": {"network": module_pin}}

evidence(resource, provider_config, module_constraint) := {"plan": {"configuration": config}, "locks": locks} if {
	call := {"source": module_pin.source, "version_constraint": module_constraint, "module": {"resources": [resource]}}
	config := {"provider_config": {"cloud": provider_config}, "root_module": {"module_calls": {"network": call}}}
}

test_pinned_configuration if {
	count(deny) == 0 with input as evidence({"mode": "managed"}, provider, "1.2.3")
}

test_provisioner_denial if {
	every kind in ["local-exec", "remote-exec"] {
		"Terraform provisioners are forbidden" in deny with input as evidence({"provisioners": [{"type": kind}]}, provider, "1.2.3")
	}
}

test_external_data_denial if {
	"external data sources are forbidden" in deny with input as evidence({"mode": "data", "type": "external"}, provider, "1.2.3")
}

test_provider_denial if {
	"unpinned provider" in deny with input as evidence({}, object.union(provider, {"version_constraint": "~> 1"}), "1.2.3")
}

test_module_denial if {
	"unpinned module" in deny with input as evidence({}, provider, ">= 1")
}

test_missing_provenance if {
	"missing configuration or dependency provenance" in deny with input as {}
}
