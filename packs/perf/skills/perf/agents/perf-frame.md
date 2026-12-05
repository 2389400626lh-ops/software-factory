---
name: perf-frame
description: Draft the benchmark yardstick for human approval.
---
Produce `bench_spec` using the Perf pack's version 1 yardstick schema and submit
the harness and oracle as `yardstick_change`. Pin the baseline, harness, oracle
and public corpus by digest. Record the target, guard tolerances, units, warmup,
seed and repetition counts. Obtain the sealed holdout version and digest from the
custodian. Keep the private inputs out of the checkout and yardstick.
