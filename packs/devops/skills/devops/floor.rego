package main

import rego.v1

# conftest input is constructed in the trusted verifier from terraform show and
# its verified, content-addressed inventory of installed dependencies.
deny contains "missing configuration or dependency provenance" if {
	not complete
}

complete if {
	is_object(input.plan.configuration.root_module)
	is_object(object.get(input.plan.configuration, "provider_config", {}))
	is_object(input.locks.providers)
	is_object(input.locks.modules)
}

deny contains "Terraform provisioners are forbidden" if {
	walk(input.plan.configuration.root_module, [path, resource])
	count(path) >= 2
	path[count(path) - 2] == "resources"
	count(resource.provisioners) > 0
}

deny contains "external data sources are forbidden" if {
	walk(input.plan.configuration.root_module, [path, resource])
	count(path) >= 2
	path[count(path) - 2] == "resources"
	resource.mode == "data"
	resource.type == "external"
}

pinned(constraint, pin) if {
	regex.match("^sha256:[0-9a-f]{64}$", pin.digest)
	regex.match(`^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$`, pin.version)
	trim_space(trim_prefix(constraint, "=")) == pin.version
}

deny contains "unpinned provider" if {
	some provider in input.plan.configuration.provider_config
	not provider_pinned(provider)
}

provider_pinned(provider) if {
	pinned(provider.version_constraint, input.locks.providers[provider.full_name])
}

deny contains "unpinned module" if {
	walk(input.plan.configuration.root_module, [path, call])
	count(path) >= 2
	path[count(path) - 2] == "module_calls"
	not module_pinned(path, call)
}

module_pinned(path, call) if {
	names := [name | some i, name in path; i > 0; path[i - 1] == "module_calls"]
	pin := input.locks.modules[concat(".", names)]
	pin.source == call.source
	module_revision_pinned(call, pin)
}

module_revision_pinned(call, pin) if {
	pinned(call.version_constraint, pin)
}

module_revision_pinned(call, pin) if {
	not call.version_constraint
	regex.match(`^git::https://[^?#]+\?ref=([a-f0-9]{40}|[a-f0-9]{64})$`, call.source)
	endswith(call.source, concat("", ["?ref=", pin.version]))
	regex.match("^sha256:[a-f0-9]{64}$", pin.digest)
}
