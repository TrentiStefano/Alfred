{{flutter_js}}
{{flutter_build_config}}

// No serviceWorkerSettings: Flutter's own worker only unregisters itself, and registering it would
// replace Alfred's app-shell worker (alfred_service_worker.js, registered by index.html).
_flutter.loader.load({
  config: {
    hostElement: document.getElementById("alfred-host"),
  },
});
