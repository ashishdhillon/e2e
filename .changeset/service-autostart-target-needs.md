---
'e2e': patch
---

Add `autoStart` to `defineService` and `needs` to targets so a service starts only for the targets that use it. Add `needs` to `defineService` so a service can start and use other services.

```ts
const seed = defineService({
  needs: { backend },
  autoStart: false,

  async *start({ services }) {
    yield { user: await services.backend.createUser('ada') };
  },
});

export default defineConfig({
  services: { backend, seed },
  targets: [{ name: 'shop', engine: web(), needs: { seed } }],
});
```

A service with `autoStart: false` starts only when a target running tests lists it in `needs`, or when a service that starts needs it. In `e2e mcp`, the same rule applies to the targets of open sessions.

For an `autoStart: false` service, only targets that list it in `needs` see its value. Other targets get `undefined`.

A service starts after the services in its `needs`, even if they set `autoStart: false`, and stops before them. `start` receives their values in the same form tests get. Each key in `needs` must match the service's name in `services`, and its value must be that same object.

See [Start a service for some targets](https://e2e.com/docs/services#start-a-service-for-some-targets).

See [Use a service in another service](https://e2e.com/docs/services#use-a-service-in-another-service).
