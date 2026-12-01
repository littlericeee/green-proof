import type { Page, Locator } from "@playwright/test";
import type { LocatorSpec } from "../types.js";

export function buildLocatorFromSpec(root: Page | Locator, spec: LocatorSpec): Locator {
  switch (spec.strategy) {
    case "testid":
      return root.getByTestId(spec.value!);
    case "role":
      return root.getByRole(spec.role as Parameters<Page["getByRole"]>[0], {
        ...(spec.name ? { name: spec.name } : {}),
        ...(spec.exact !== undefined ? { exact: spec.exact } : {})
      });
    case "label":
      return root.getByLabel(spec.value!, { exact: spec.exact ?? false });
    case "text":
      return root.getByText(spec.value!, { exact: spec.exact ?? false });
    case "scoped_css":
      return root.locator(spec.value!);
  }
}
