# Code review rubric

The judge sees only the work item and the change. It returns `{verdict, findings[], confidence}`.

1. Does the change do what the work item asks, and nothing else?
2. Are failure cases handled, and are they logged where an operator would look?
3. Do the tests check behavior a user depends on, not implementation details?
