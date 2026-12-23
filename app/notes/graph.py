from collections import deque

from sqlalchemy import text

from ..extensions import db


def build_graph(user_id, center_id=None, depth=1):
    """Build {nodes, edges} for current user in a single aggregate SQL pass."""
    rows = db.session.execute(
        text(
            """
            SELECT
                n.id AS note_id,
                n.title AS title,
                n.folder_id AS folder_id,
                GROUP_CONCAT(DISTINCT nt.name) AS tags_csv
            FROM note n
            LEFT JOIN note_tag nt ON nt.note_id = n.id AND nt.user_id = n.user_id
            WHERE n.user_id = :uid AND n.deleted_at IS NULL
            GROUP BY n.id
            """
        ),
        {"uid": user_id},
    ).fetchall()

    link_rows = db.session.execute(
        text(
            """
            SELECT DISTINCT
                source_id,
                target_id,
                target_title
            FROM note_link
            WHERE user_id = :uid
            """
        ),
        {"uid": user_id},
    ).fetchall()

    nodes_map = {}
    for row in rows:
        tags = sorted(t for t in (row.tags_csv or "").split(",") if t)
        nodes_map[row.note_id] = {
            "id": row.note_id,
            "title": row.title,
            "folder_id": row.folder_id,
            "tags": tags,
            "degree": 0,
            "ghost": False,
        }

    edges = []
    seen_edges = set()
    adj = {}
    for lr in link_rows:
        src = lr.source_id
        if src not in nodes_map:
            continue
        if lr.target_id is not None and lr.target_id in nodes_map:
            tgt = lr.target_id
        else:
            ghost_key = f"ghost:{(lr.target_title or '').strip().lower()}"
            if not lr.target_title or not lr.target_title.strip():
                continue
            if ghost_key not in nodes_map:
                nodes_map[ghost_key] = {
                    "id": ghost_key,
                    "title": lr.target_title.strip(),
                    "tags": [],
                    "degree": 0,
                    "ghost": True,
                }
            tgt = ghost_key

        if src == tgt:
            continue
        edge_key = (src, tgt)
        if edge_key in seen_edges:
            continue
        seen_edges.add(edge_key)
        edges.append({"source": src, "target": tgt})
        adj.setdefault(src, set()).add(tgt)
        adj.setdefault(tgt, set()).add(src)

    for e in edges:
        nodes_map[e["source"]]["degree"] += 1
        nodes_map[e["target"]]["degree"] += 1

    if center_id is not None:
        if center_id not in nodes_map:
            return {"nodes": [], "edges": []}
        max_depth = max(1, min(3, int(depth or 1)))
        visited = {center_id}
        q = deque([(center_id, 0)])
        while q:
            cur, d = q.popleft()
            if d >= max_depth:
                continue
            for nxt in adj.get(cur, ()):
                if nxt not in visited:
                    visited.add(nxt)
                    q.append((nxt, d + 1))
        filtered_nodes = [v for k, v in nodes_map.items() if k in visited]
        filtered_edges = [e for e in edges if e["source"] in visited and e["target"] in visited]
        return {"nodes": filtered_nodes, "edges": filtered_edges}

    return {"nodes": list(nodes_map.values()), "edges": edges}
