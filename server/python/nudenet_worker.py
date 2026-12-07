#!/usr/bin/env python3
"""Optional local Python NudeNet inference worker for extracted FFmpeg video frames."""
import json
import sys

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Image paths JSON file argument required."}))
        sys.exit(2)

    try:
        from nudenet import NudeDetector
    except Exception as exc:
        print(json.dumps({"error": f"NudeNet python package unavailable: {exc}"}))
        sys.exit(3)

    manifest_path = sys.argv[1]
    with open(manifest_path, "r", encoding="utf-8") as f:
        image_paths = json.load(f)

    detector = NudeDetector()
    results = []
    for img_path in image_paths:
        detections = detector.detect(img_path)
        results.append({"path": img_path, "detections": detections})

    print(json.dumps({"engine": "nudenet-python", "results": results}))

if __name__ == "__main__":
    main()
