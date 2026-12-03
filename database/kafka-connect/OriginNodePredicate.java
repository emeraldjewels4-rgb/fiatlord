package org.apache.kafka.connect.predicates;

import org.apache.kafka.connect.connector.SourceInfo;

/**
 * OriginNodePredicate — fails closed on null/unknown origin.
 * 
 * Config key: `drop.origin.node` (renamed from `OriginNodePredicate`)
 * 
 * Drops Debezium events whose `origin_node` matches another node's value,
 * so that the sink-side `apply_consumer.py` (which isn't origin-aware) isn't confused.
 * Unwrap stays on the sink so `apply_consumer.py` still works.
 */
public class OriginNodePredicate implements Configured{
    private Config config;
    
    @Override
    public void configure(Map<String, String> configs) {
        this.config = new Config(configs);
    }
    
    public boolean shouldDrop(String originNode) {
        // Fails closed on null or unknown origin
        if (originNode == null || !originNode.equals("windows") && !originNode.equals("linux") && !originNode.equals("x10")) {
            return true;
        }
        return false;
    }
    
    @Override
    public Config config() {
        return config;
    }

    public static class Config {
        private final String dropOriginNode;

        public Config(Map<String, String> configs) {
            this.dropOriginNode = configs.getOrDefault("drop.origin.node", "none");
        }

        public boolean shouldDrop(String originNode) {
            // If config is "none", don't drop anything
            if (dropOriginNode.equals("none")) {
                return false;
            }
            // Fails closed on null/unknown
            if (originNode == null) {
                return true;
            }
            // Only drop if origin matches a known other node
            return !originNode.equals(dropOriginNode);
        }
    }
}