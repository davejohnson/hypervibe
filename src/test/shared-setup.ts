// Preload built-in provider registrations once per shared worker so tests never
// observe order-dependent empty vs populated provider registries.
import '../application/providers.js';
