package app.cartae.bridget

import org.json.JSONArray
import org.json.JSONObject

/**
 * Modèles Kotlin typés (spec 306 / porte D15) remplaçant les accès `org.json.JSONObject` bruts
 * dans `MobileViewModel` et les écrans Compose.
 */
enum class NotificationUrgency(val wire: String, val rank: Int) {
    ALL("all", 0),
    NORMAL("normal", 1),
    HIGH("high", 2);

    companion object {
        fun parse(raw: String?): NotificationUrgency =
            entries.firstOrNull { it.wire.equals(raw?.trim(), ignoreCase = true) } ?: ALL
    }
}

data class NotificationFilterPreferences(
    val projects: Set<String> = emptySet(),
    val minUrgency: NotificationUrgency = NotificationUrgency.ALL,
) {
    fun matches(project: String?, urgency: NotificationUrgency): Boolean {
        if (urgency.rank < minUrgency.rank) return false
        if (projects.isEmpty()) return true
        return project != null && projects.any { it.equals(project, ignoreCase = true) }
    }

    fun toMap(): Map<String, Any> = mapOf(
        "projects" to projects.sorted(),
        "min_urgency" to minUrgency.wire,
    )

    fun toJson(): JSONObject = JSONObject().apply {
        put("projects", JSONArray(projects.sorted()))
        put("min_urgency", minUrgency.wire)
    }

    companion object {
        fun fromMap(map: Map<String, Any?>?): NotificationFilterPreferences {
            if (map == null) return NotificationFilterPreferences()
            val rawProjects = map["projects"] as? Iterable<*>
            val set = buildSet {
                rawProjects?.forEach { entry ->
                    val item = entry?.toString()?.trim().orEmpty()
                    if (item.isNotEmpty()) add(item)
                }
            }
            return NotificationFilterPreferences(
                projects = set,
                minUrgency = NotificationUrgency.parse(map["min_urgency"]?.toString()),
            )
        }

        fun fromJson(json: JSONObject?): NotificationFilterPreferences {
            if (json == null) return NotificationFilterPreferences()
            val array = json.optJSONArray("projects")
            val projectsList = buildList {
                if (array != null) {
                    for (i in 0 until array.length()) {
                        add(array.optString(i))
                    }
                }
            }
            return fromMap(
                mapOf(
                    "projects" to projectsList,
                    "min_urgency" to json.optString("min_urgency"),
                ),
            )
        }
    }
}

data class MobileAgentSummary(
    val id: String,
    val name: String,
    val state: String,
    val host: String,
    val project: String,
    val provider: String,
    val canRelaunch: Boolean,
) {
    companion object {
        fun fromMap(map: Map<String, Any?>): MobileAgentSummary {
            val state = map["state"]?.toString()?.takeIf { it.isNotEmpty() } ?: "unknown"
            return MobileAgentSummary(
                id = (map["agent_id"] ?: map["id"])?.toString().orEmpty(),
                name = (map["display_name"] ?: map["name"])?.toString().orEmpty(),
                state = state,
                host = map["host"]?.toString().orEmpty(),
                project = map["project"]?.toString().orEmpty(),
                provider = (map["provider"] ?: map["agent_type"])?.toString().orEmpty(),
                canRelaunch = state == "stopped" || state == "unreachable",
            )
        }

        fun fromJson(json: JSONObject): MobileAgentSummary = fromMap(
            mapOf(
                "agent_id" to json.optString("agent_id", json.optString("id")),
                "display_name" to json.optString("display_name", json.optString("name")),
                "state" to json.optString("state", "unknown"),
                "host" to json.optString("host"),
                "project" to json.optString("project"),
                "provider" to json.optString("provider", json.optString("agent_type")),
            ),
        )
    }
}

data class MobileLedgerSearchEntry(
    val id: String,
    val agentId: String,
    val project: String,
    val sender: String,
    val body: String,
    val timestampSecs: Long,
) {
    companion object {
        fun fromMap(map: Map<String, Any?>): MobileLedgerSearchEntry = MobileLedgerSearchEntry(
            id = map["id"]?.toString().orEmpty(),
            agentId = map["agent_id"]?.toString().orEmpty(),
            project = map["project"]?.toString().orEmpty(),
            sender = map["from"]?.toString().orEmpty(),
            body = map["body"]?.toString().orEmpty(),
            timestampSecs = (map["ts"] as? Number)?.toLong() ?: map["ts"]?.toString()?.toLongOrNull() ?: 0L,
        )

        fun fromJson(json: JSONObject): MobileLedgerSearchEntry = fromMap(
            mapOf(
                "id" to json.optString("id"),
                "agent_id" to json.optString("agent_id"),
                "project" to json.optString("project"),
                "from" to json.optString("from"),
                "body" to json.optString("body"),
                "ts" to json.optLong("ts", 0L),
            ),
        )
    }
}

data class OptInSpecialistLaunchRequest(
    val specialistId: String,
    val project: String,
    val brief: String,
    val commandId: String,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("specialist_id", specialistId)
        .put("project", project)
        .put("brief", brief)
        .put("command_id", commandId)
}
