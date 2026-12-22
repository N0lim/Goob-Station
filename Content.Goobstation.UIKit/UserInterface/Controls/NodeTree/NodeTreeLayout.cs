using System.Linq;
using System.Numerics;

namespace Content.Goobstation.UIKit.UserInterface.Controls.NodeTree;

/// <summary>
/// Result of a <see cref="NodeTreeLayout"/> computation.
/// </summary>
/// <param name="NodePositions">
/// Final position of every input node, in the same order as the input. Positions are in grid units —
/// the same units <see cref="NodeTreeView.Spacing"/> scales by — centered around the origin.
/// </param>
/// <param name="EdgeWaypoints">
/// Intermediate waypoints for every input edge, in the same order as the input. Empty for edges that
/// connect adjacent ranks; used to route long edges through dummy nodes, the way graphviz does.
/// </param>
public readonly record struct NodeTreeLayoutResult(
    IReadOnlyList<Vector2> NodePositions,
    IReadOnlyList<IReadOnlyList<Vector2>> EdgeWaypoints);

/// <summary>
/// Layered (hierarchical) graph drawing in the spirit of graphviz' <c>dot</c> (the Sugiyama framework):
/// longest-path rank assignment, dummy nodes for edges spanning multiple ranks, median-heuristic
/// crossing minimization, and neighbor-median coordinate assignment. Pure computation with no UI
/// dependencies, so it can be exercised outside the engine.
/// </summary>
public static class NodeTreeLayout
{
    private const int OrderingSweeps = 8;
    private const int CoordinatePasses = 6;

    /// <summary>Minimum center-to-center distance between two nodes of the same rank, in grid units.</summary>
    private const double NodeGap = 1.0;

    public static NodeTreeLayoutResult Compute(int nodeCount, IReadOnlyList<(int From, int To)> edges)
    {
        var waypoints = new List<IReadOnlyList<Vector2>>(edges.Count);
        for (var i = 0; i < edges.Count; i++)
            waypoints.Add(Array.Empty<Vector2>());

        if (nodeCount == 0)
            return new NodeTreeLayoutResult(Array.Empty<Vector2>(), waypoints);

        var outgoing = NewListArray(nodeCount);
        for (var i = 0; i < edges.Count; i++)
        {
            var (from, to) = edges[i];
            if (from == to)
                continue; // self-loops carry no hierarchical information

            outgoing[from].Add(i);
        }

        var backEdges = FindBackEdges(nodeCount, edges, outgoing);
        var ranks = AssignRanks(nodeCount, edges, outgoing, backEdges);
        var graph = BuildLayoutGraph(nodeCount, edges, ranks, backEdges);
        var layers = MinimizeCrossings(graph, InitialLayers(graph));
        var xs = AssignCoordinates(graph, layers);

        // Center the result around the origin so NodeTreeView's own centering applies.
        var minX = double.PositiveInfinity;
        var maxX = double.NegativeInfinity;
        for (var v = 0; v < nodeCount; v++)
        {
            minX = Math.Min(minX, xs[v]);
            maxX = Math.Max(maxX, xs[v]);
        }

        var centerX = (minX + maxX) / 2;
        var centerY = (layers.Count - 1) / 2.0;

        var positions = new Vector2[graph.Count];
        for (var v = 0; v < graph.Count; v++)
            positions[v] = new Vector2((float)(xs[v] - centerX), (float)(graph.Rank[v] - centerY));

        var nodePositions = new Vector2[nodeCount];
        Array.Copy(positions, nodePositions, nodeCount);

        for (var i = 0; i < edges.Count; i++)
        {
            if (graph.Chains[i] is not { Count: > 0 } chain)
                continue;

            var route = new Vector2[chain.Count];
            for (var j = 0; j < chain.Count; j++)
                route[j] = positions[chain[j]];

            waypoints[i] = route;
        }

        return new NodeTreeLayoutResult(nodePositions, waypoints);
    }

    /// <summary>Allocates an array of <paramref name="length"/> independent, ready-to-use lists.</summary>
    private static List<int>[] NewListArray(int length)
    {
        var array = new List<int>[length];
        for (var i = 0; i < length; i++)
            array[i] = new List<int>();
        return array;
    }

    /// <summary>
    /// Marks edges that close a cycle (DFS back edges) so ranking sees a DAG. The removed edges are
    /// still drawn by the view, just without hierarchical routing.
    /// </summary>
    private static bool[] FindBackEdges(int nodeCount, IReadOnlyList<(int From, int To)> edges, List<int>[] outgoing)
    {
        var backEdges = new bool[edges.Count];
        var color = new byte[nodeCount]; // 0 = unvisited, 1 = on the stack, 2 = finished
        var stack = new Stack<(int Node, int Next)>();

        for (var start = 0; start < nodeCount; start++)
        {
            if (color[start] != 0)
                continue;

            color[start] = 1;
            stack.Push((start, 0));
            while (stack.Count > 0)
            {
                var (node, next) = stack.Peek();
                if (next >= outgoing[node].Count)
                {
                    stack.Pop();
                    color[node] = 2;
                    continue;
                }

                stack.Pop();
                stack.Push((node, next + 1));

                var edge = outgoing[node][next];
                var to = edges[edge].To;
                if (color[to] == 1)
                    backEdges[edge] = true;
                else if (color[to] == 0)
                {
                    color[to] = 1;
                    stack.Push((to, 0));
                }
            }
        }

        return backEdges;
    }

    /// <summary>Longest-path layering over the acyclic remainder: roots sit on rank 0.</summary>
    private static int[] AssignRanks(int nodeCount, IReadOnlyList<(int From, int To)> edges, List<int>[] outgoing, bool[] backEdges)
    {
        var ranks = new int[nodeCount];
        var indegree = new int[nodeCount];
        for (var i = 0; i < edges.Count; i++)
        {
            if (backEdges[i] || edges[i].From == edges[i].To)
                continue;

            indegree[edges[i].To]++;
        }

        var queue = new Queue<int>();
        for (var v = 0; v < nodeCount; v++)
            if (indegree[v] == 0)
                queue.Enqueue(v);

        while (queue.Count > 0)
        {
            var v = queue.Dequeue();
            foreach (var edge in outgoing[v])
            {
                if (backEdges[edge])
                    continue;

                var to = edges[edge].To;
                ranks[to] = Math.Max(ranks[to], ranks[v] + 1);
                if (--indegree[to] == 0)
                    queue.Enqueue(to);
            }
        }

        return ranks;
    }

    /// <summary>
    /// Expands every edge spanning multiple ranks into a chain through one dummy node per intermediate
    /// rank, so all layout edges connect adjacent ranks. Real nodes keep ids <c>0..nodeCount-1</c>;
    /// dummies are appended after them.
    /// </summary>
    private static LayoutGraph BuildLayoutGraph(int nodeCount, IReadOnlyList<(int From, int To)> edges, int[] ranks, bool[] backEdges)
    {
        var layoutEdges = new List<(int From, int To)>(edges.Count);
        var chains = NewListArray(edges.Count);
        var dummyRanks = new List<int>();
        var dummyCount = 0;

        for (var i = 0; i < edges.Count; i++)
        {
            var (from, to) = edges[i];
            if (from == to || backEdges[i])
                continue; // the view draws these as plain elbows

            var span = ranks[to] - ranks[from];
            if (span <= 1)
            {
                layoutEdges.Add((from, to));
                continue;
            }

            var chain = new List<int>(span - 1);
            var previous = from;
            for (var rank = ranks[from] + 1; rank < ranks[to]; rank++)
            {
                var dummy = nodeCount + dummyCount++;
                chain.Add(dummy);
                dummyRanks.Add(rank);
                layoutEdges.Add((previous, dummy));
                previous = dummy;
            }

            layoutEdges.Add((previous, to));
            chains[i] = chain;
        }

        var count = nodeCount + dummyCount;
        var layoutRank = new int[count];
        for (var v = 0; v < nodeCount; v++)
            layoutRank[v] = ranks[v];
        for (var d = 0; d < dummyCount; d++)
            layoutRank[nodeCount + d] = dummyRanks[d];

        var incoming = NewListArray(count);
        var outgoing = NewListArray(count);
        for (var i = 0; i < layoutEdges.Count; i++)
        {
            var (from, to) = layoutEdges[i];
            outgoing[from].Add(i);
            incoming[to].Add(i);
        }

        return new LayoutGraph(count, layoutRank, incoming, outgoing, layoutEdges, chains);
    }

    private static List<List<int>> InitialLayers(LayoutGraph graph)
    {
        var rankCount = 0;
        foreach (var r in graph.Rank)
            rankCount = Math.Max(rankCount, r + 1);

        var layers = new List<List<int>>(rankCount);
        for (var r = 0; r < rankCount; r++)
            layers.Add(new List<int>());

        for (var v = 0; v < graph.Count; v++)
            layers[graph.Rank[v]].Add(v);

        return layers;
    }

    /// <summary>
    /// Median-heuristic crossing reduction: alternating downward/upward barycentric sweeps, keeping
    /// the ordering with the fewest crossings seen so far.
    /// </summary>
    private static List<List<int>> MinimizeCrossings(LayoutGraph graph, List<List<int>> layers)
    {
        var best = CloneLayers(layers);
        var bestCrossings = CountCrossings(graph, best);

        var current = CloneLayers(layers);
        for (var sweep = 0; sweep < OrderingSweeps; sweep++)
        {
            if (sweep % 2 == 0)
            {
                for (var rank = 1; rank < current.Count; rank++)
                    MedianSort(current, rank, graph, fromBelow: true);
            }
            else
            {
                for (var rank = current.Count - 2; rank >= 0; rank--)
                    MedianSort(current, rank, graph, fromBelow: false);
            }

            var crossings = CountCrossings(graph, current);
            if (crossings >= bestCrossings)
                continue;

            bestCrossings = crossings;
            best = CloneLayers(current);
        }

        return best;
    }

    private static void MedianSort(List<List<int>> layers, int rank, LayoutGraph graph, bool fromBelow)
    {
        var neighborRank = fromBelow ? rank - 1 : rank + 1;
        if (neighborRank < 0 || neighborRank >= layers.Count)
            return;

        var positions = new int[graph.Count];
        var neighborLayer = layers[neighborRank];
        for (var i = 0; i < neighborLayer.Count; i++)
            positions[neighborLayer[i]] = i;

        var layer = layers[rank];
        var bufferSize = 0;
        foreach (var node in layer)
            bufferSize = Math.Max(bufferSize, (fromBelow ? graph.Incoming[node] : graph.Outgoing[node]).Count);

        var buffer = new int[Math.Max(bufferSize, 1)];
        var keys = new double[layer.Count];
        for (var i = 0; i < layer.Count; i++)
        {
            var node = layer[i];
            var count = 0;
            foreach (var edge in fromBelow ? graph.Incoming[node] : graph.Outgoing[node])
            {
                var (from, to) = graph.Edges[edge];
                buffer[count++] = positions[fromBelow ? from : to];
            }

            keys[i] = count > 0 ? Median(buffer.AsSpan(0, count)) : i;
        }

        var sorted = new List<int>(layer.Count);
        foreach (var i in Enumerable.Range(0, layer.Count).OrderBy(index => keys[index]))
            sorted.Add(layer[i]);

        layers[rank] = sorted;
    }

    private static int CountCrossings(LayoutGraph graph, List<List<int>> layers)
    {
        var positions = new int[graph.Count];
        var crossings = 0;

        for (var rank = 0; rank + 1 < layers.Count; rank++)
        {
            for (var i = 0; i < layers[rank].Count; i++)
                positions[layers[rank][i]] = i;
            for (var i = 0; i < layers[rank + 1].Count; i++)
                positions[layers[rank + 1][i]] = i;

            // Layout edges span exactly one rank by construction, so a single filter collects them all.
            var upper = new List<int>();
            var lower = new List<int>();
            foreach (var (from, to) in graph.Edges)
            {
                if (graph.Rank[from] != rank)
                    continue;

                upper.Add(positions[from]);
                lower.Add(positions[to]);
            }

            for (var a = 0; a < upper.Count; a++)
                for (var b = a + 1; b < upper.Count; b++)
                    if ((upper[a] - upper[b]) * (lower[a] - lower[b]) < 0)
                        crossings++;
        }

        return crossings;
    }

    /// <summary>
    /// Iterative neighbor-median coordinate assignment: every layer is pulled toward the median of its
    /// neighbors' positions, alternating direction, then overlaps are removed while preserving order.
    /// </summary>
    private static double[] AssignCoordinates(LayoutGraph graph, List<List<int>> layers)
    {
        var xs = new double[graph.Count];
        for (var rank = 0; rank < layers.Count; rank++)
            for (var i = 0; i < layers[rank].Count; i++)
                xs[layers[rank][i]] = i;

        for (var pass = 0; pass < CoordinatePasses; pass++)
        {
            if (pass % 2 == 0)
            {
                for (var rank = 1; rank < layers.Count; rank++)
                    RefineLayer(graph, layers, rank, xs, fromBelow: true);
            }
            else
            {
                for (var rank = layers.Count - 2; rank >= 0; rank--)
                    RefineLayer(graph, layers, rank, xs, fromBelow: false);
            }
        }

        return xs;
    }

    private static void RefineLayer(LayoutGraph graph, List<List<int>> layers, int rank, double[] xs, bool fromBelow)
    {
        var layer = layers[rank];
        if (layer.Count == 0)
            return;

        var bufferSize = 0;
        foreach (var node in layer)
            bufferSize = Math.Max(bufferSize, (fromBelow ? graph.Incoming[node] : graph.Outgoing[node]).Count);

        var buffer = new double[Math.Max(bufferSize, 1)];
        var targets = new double[layer.Count];
        for (var i = 0; i < layer.Count; i++)
        {
            var node = layer[i];
            var count = 0;
            foreach (var edge in fromBelow ? graph.Incoming[node] : graph.Outgoing[node])
            {
                var (from, to) = graph.Edges[edge];
                buffer[count++] = xs[fromBelow ? from : to];
            }

            targets[i] = count > 0 ? Median(buffer.AsSpan(0, count)) : xs[node];
        }

        for (var i = 0; i < layer.Count; i++)
            xs[layer[i]] = targets[i];

        // Enforce the minimum spacing without reordering the layer...
        for (var i = 1; i < layer.Count; i++)
            xs[layer[i]] = Math.Max(xs[layer[i]], xs[layer[i - 1]] + NodeGap);

        // ...then keep the layer centered on where its neighbors want it, which cancels the drift
        // the one-directional sweep above introduces.
        var meanTarget = 0.0;
        var meanX = 0.0;
        for (var i = 0; i < layer.Count; i++)
        {
            meanTarget += targets[i];
            meanX += xs[layer[i]];
        }

        var shift = meanTarget / layer.Count - meanX / layer.Count;
        for (var i = 0; i < layer.Count; i++)
            xs[layer[i]] += shift;
    }

    private static double Median(ReadOnlySpan<int> values)
    {
        var sorted = values.ToArray();
        Array.Sort(sorted);
        return sorted.Length % 2 == 1
            ? sorted[sorted.Length / 2]
            : (sorted[sorted.Length / 2 - 1] + sorted[sorted.Length / 2]) / 2.0;
    }

    private static double Median(ReadOnlySpan<double> values)
    {
        var sorted = values.ToArray();
        Array.Sort(sorted);
        return sorted.Length % 2 == 1
            ? sorted[sorted.Length / 2]
            : (sorted[sorted.Length / 2 - 1] + sorted[sorted.Length / 2]) / 2.0;
    }

    private static List<List<int>> CloneLayers(List<List<int>> layers)
    {
        var clone = new List<List<int>>(layers.Count);
        foreach (var layer in layers)
            clone.Add(new List<int>(layer));

        return clone;
    }

    private sealed record LayoutGraph(
        int Count,
        int[] Rank,
        List<int>[] Incoming,
        List<int>[] Outgoing,
        List<(int From, int To)> Edges,
        List<int>[] Chains);
}