import { registerFoundryModule } from './bridge.mjs';

Hooks.once('init', () => {
  registerFoundryModule({
    hooks: Hooks,
    game,
    notify: (message) => ui.notifications.warn(message),
  });
});