# napcat-plugin-fish-jm

This plugin keeps the two supplied packages unchanged under `fish/` and `jm/`.
The NapCat entry only converts message events to the original OneBot adapter
shape and routes native NapCat actions through `context.actions.call`.

Commands:

- Quote an image and send `/鱼鱼找鸡`.
- Send `/jm 123456`.

The NapCat configuration belongs in `config/plugins/napcat-plugin-fish-jm/config.json`.
Relative paths in the `jm` section are resolved from the plugin directory.

The installed NapCat build must allow `napcat-plugin-fish-jm` in its plugin ID
whitelist before the plugin can load. Enabling it in `plugins.json` alone is not
sufficient on builds that restrict loading to bundled plugin IDs.
