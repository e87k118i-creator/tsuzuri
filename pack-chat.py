"""Build a transient Tsuzuri import from a JSON manifest on stdin."""

import argparse
import base64
import json
import mimetypes
import os
from pathlib import Path
import sys
import uuid


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="New file outside the Git workspace")
    output = parser.parse_args().output.resolve()
    if Path(__file__).resolve().parent in output.parents:
        parser.error("write the private import outside the repository")

    manifest = json.load(sys.stdin)
    for section in manifest["sections"]:
        # The originating thread/message and section key must be stable on retry.
        section["importId"] = str(uuid.uuid5(uuid.NAMESPACE_URL, section.pop("sourceKey")))
        for image in section["images"]:
            path = Path(image.pop("path"))
            image["type"] = image.get("type") or mimetypes.guess_type(path)[0]
            image["base64"] = base64.b64encode(path.read_bytes()).decode("ascii")

    manifest["format"] = "tsuzuri-chat/v1"
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(manifest, stream, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
