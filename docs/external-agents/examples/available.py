"""Read the tools for one wake. Python 3.10+, standard library only."""
import json
import os
import sys
from http.client import HTTPSConnection
from urllib.parse import urlsplit
from uuid import UUID


def available(origin, token, wake_id, message_id):
    target = urlsplit(origin)
    if (target.scheme != "https" or not target.hostname or target.username is not None
            or origin != "https://" + target.netloc or not token):
        raise ValueError("Expected HTTPS origin and agent credential")
    body = {"wake_id": str(UUID(wake_id)), "message_id": str(UUID(message_id))}
    conn = HTTPSConnection(target.hostname, target.port, timeout=10)
    try:
        conn.request("POST", "/api/external-agents/v1/me/tools/available",
                     json.dumps(body), {"Content-Type": "application/json",
                                        "Authorization": "Bearer " + token})
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f"Discovery failed (HTTP {response.status})")
        return json.load(response)["tools"]
    finally:
        conn.close()


if __name__ == "__main__":
    for tool in available(os.environ["CHAT_ORIGIN"], os.environ["CHAT_AGENT_TOKEN"], *sys.argv[1:]):
        print(tool["source"], tool["name"], tool["binding_id"], tool["revision"],
              "review required" if tool["requires_approval"] else "submit for decision")
