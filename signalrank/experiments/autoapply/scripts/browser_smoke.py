"""Local synthetic browser smoke, sandbox required."""
import json
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, chromium_sandbox=True)
    try:
        page = browser.new_page()
        page.set_content('<title>Local browser ready</title><input aria-label="Name">')
        field = page.get_by_label("Name", exact=True)
        field.fill("Synthetic Applicant")
        assert field.input_value() == "Synthetic Applicant"
        print(json.dumps({"title": page.title(), "browser": browser.version,
                          "sandbox_requested": True, "synthetic": True}))
    finally:
        browser.close()
