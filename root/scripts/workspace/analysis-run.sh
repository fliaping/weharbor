#!/usr/bin/with-contenv bash
set -e
export HOME=/config
export WECHAT_TOOL_CAPTURE_HELPER=/usr/local/bin/weharbor-capture-key
export PYTHONPATH=/opt/weharbor/analysis/src
export WECHAT_TOOL_DATA_DIR=/config/.local/share/weharbor/analysis
export WECHAT_TOOL_OUTPUT_DIR=${WECHAT_TOOL_DATA_DIR}/output
export WECHAT_TOOL_UI_DIR=/opt/weharbor/analysis/ui
# The final image does not put the bundled Node on PATH; 朋友圈 media decryption
# (WxIsaac64 keystream) needs it explicitly.
export WECHAT_TOOL_NODE_EXECUTABLE=/opt/weharbor/node/bin/node
export WECHAT_TOOL_NODE_MODE=node
# Daily analysis logs are kept for two weeks (the service had no retention).
export WECHAT_TOOL_LOG_RETENTION_DAYS=${WECHAT_TOOL_LOG_RETENTION_DAYS:-14}
exec s6-setuidgid abc /opt/weharbor/python/bin/python -m uvicorn \
    wechat_decrypt_tool.api:app --host 127.0.0.1 --port 10392 --root-path /analysis
