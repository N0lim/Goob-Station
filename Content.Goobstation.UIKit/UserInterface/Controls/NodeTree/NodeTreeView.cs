using System.Numerics;
using Robust.Client.Graphics;
using Robust.Client.UserInterface;
using Robust.Shared.Input;

namespace Content.Goobstation.UIKit.UserInterface.Controls.NodeTree;

public sealed class NodeTreeView : Control
{
    public float Spacing { get; set; } = 150f;
    public Vector2 NodeSize { get; set; } = new(80, 80);
    public float MinZoom { get; set; } = 0.5f;
    public float MaxZoom { get; set; } = 2f;
    public float ZoomStep { get; set; } = 0.125f;
    public float EdgeThickness { get; set; } = 2f;
    public Color EdgeColor { get; set; } = Color.White;
    public Vector2 Home { get; set; }

    public float Zoom => _zoom;

    private readonly Dictionary<Control, Placement> _placements = new();
    private readonly List<NodeTreeEdge> _edges = new();
    private Vector2 _pan;
    private float _zoom = 1f;
    private bool _dragging;

    public NodeTreeView()
    {
        MouseFilter = MouseFilterMode.Stop;
        RectClipContent = true;
    }

    public void AddNode(Control node, Vector2 position)
    {
        _placements[node] = new Placement(position, true, false);
        AddChild(node);
    }

    /// <summary>
    /// Adds a node whose position is computed later by <see cref="AutoLayout"/> from the edge graph,
    /// instead of being placed manually.
    /// </summary>
    public void AddNode(Control node)
    {
        _placements[node] = new Placement(Vector2.Zero, true, true);
        AddChild(node);
    }

    public void AddDecoration(Control control, Vector2 position)
    {
        _placements[control] = new Placement(position, false, false);
        AddChild(control);
    }

    public NodeTreeEdge AddEdge(Control from, Control to)
    {
        var edge = new NodeTreeEdge(from, to) { Color = EdgeColor };
        _edges.Add(edge);
        return edge;
    }

    /// <summary>
    /// Computes positions for every auto-placed node from the edge graph, in the spirit of graphviz'
    /// <c>dot</c>: nodes are layered by dependency depth, edges spanning multiple ranks are routed
    /// through dummy nodes, and crossings are minimized. Nodes added with an explicit position keep
    /// theirs. Call once after all nodes and edges have been added.
    /// </summary>
    public void AutoLayout()
    {
        var autoNodes = new List<Control>();
        foreach (var child in Children)
        {
            if (_placements.TryGetValue(child, out var placement) && placement.Auto)
                autoNodes.Add(child);
        }

        if (autoNodes.Count == 0)
            return;

        var index = new Dictionary<Control, int>(autoNodes.Count);
        for (var i = 0; i < autoNodes.Count; i++)
            index[autoNodes[i]] = i;

        // Edges touching non-auto controls (decorations) fall back to plain elbows.
        var graphEdges = new List<(int From, int To)>(_edges.Count);
        var edgeGraphIndex = new int[_edges.Count];
        for (var i = 0; i < _edges.Count; i++)
        {
            var edge = _edges[i];
            if (index.TryGetValue(edge.From, out var from) && index.TryGetValue(edge.To, out var to))
            {
                edgeGraphIndex[i] = graphEdges.Count;
                graphEdges.Add((from, to));
            }
            else
                edgeGraphIndex[i] = -1;
        }

        var result = NodeTreeLayout.Compute(autoNodes.Count, graphEdges);

        for (var i = 0; i < autoNodes.Count; i++)
            _placements[autoNodes[i]] = new Placement(result.NodePositions[i], true, true);

        for (var i = 0; i < _edges.Count; i++)
            _edges[i].Waypoints = edgeGraphIndex[i] >= 0 ? result.EdgeWaypoints[edgeGraphIndex[i]] : null;

        InvalidateMeasure();
        InvalidateArrange();
    }

    public void Clear()
    {
        _edges.Clear();
        _placements.Clear();
        RemoveAllChildren();
    }

    public void Recenter()
    {
        _pan = -Home * Spacing * _zoom;
        InvalidateArrange();
    }

    protected override void ChildRemoved(Control child)
    {
        base.ChildRemoved(child);

        _placements.Remove(child);
        _edges.RemoveAll(e => e.From == child || e.To == child);
    }

    protected override Vector2 MeasureOverride(Vector2 availableSize)
    {
        var nodeSize = NodeSize * _zoom;
        foreach (var child in Children)
        {
            var scaled = _placements.TryGetValue(child, out var placement) && placement.Scaled;
            child.Measure(scaled ? nodeSize : new Vector2(float.PositiveInfinity, float.PositiveInfinity));
        }

        return Vector2.Zero;
    }

    protected override Vector2 ArrangeOverride(Vector2 finalSize)
    {
        var origin = finalSize / 2 + _pan;
        var nodeSize = NodeSize * _zoom;
        foreach (var child in Children)
        {
            if (!_placements.TryGetValue(child, out var placement))
            {
                child.Arrange(UIBox2.FromDimensions(Vector2.Zero, child.DesiredSize));
                continue;
            }

            var size = placement.Scaled ? nodeSize : child.DesiredSize;
            var center = origin + placement.Position * Spacing * _zoom;
            child.Arrange(UIBox2.FromDimensions(center - size / 2, size));
        }

        return finalSize;
    }

    protected override void Draw(DrawingHandleScreen handle)
    {
        base.Draw(handle);

        var thickness = MathF.Max(1f, EdgeThickness * UIScale * _zoom);
        // Draw works in physical pixels (PixelCenter is physical), while _pan and Size are virtual.
        var origin = (Size / 2 + _pan) * UIScale;
        foreach (var edge in _edges)
        {
            if (!edge.From.Visible || !edge.To.Visible)
                continue;

            var previous = PixelCenter(edge.From);
            if (edge.Waypoints is not { Count: > 0 })
            {
                DrawElbow(handle, previous, PixelCenter(edge.To), thickness, edge.Color);
                continue;
            }

            // Multi-rank edges bend at dummy-node positions instead of cutting across whole ranks.
            foreach (var waypoint in edge.Waypoints)
            {
                var next = origin + waypoint * Spacing * _zoom * UIScale;
                DrawElbow(handle, previous, next, thickness, edge.Color);
                previous = next;
            }

            DrawElbow(handle, previous, PixelCenter(edge.To), thickness, edge.Color);
        }
    }

    private static Vector2 PixelCenter(Control control)
    {
        return (Vector2) control.PixelPosition + (Vector2) control.PixelSize / 2;
    }

    private static void DrawElbow(DrawingHandleScreen handle, Vector2 from, Vector2 to, float thickness, Color color)
    {
        if (MathF.Abs(from.X - to.X) < 1f || MathF.Abs(from.Y - to.Y) < 1f)
        {
            DrawSegment(handle, from, to, thickness, color);
            return;
        }

        var midY = (from.Y + to.Y) / 2;
        var bendA = new Vector2(from.X, midY);
        var bendB = new Vector2(to.X, midY);
        DrawSegment(handle, from, bendA, thickness, color);
        DrawSegment(handle, bendA, bendB, thickness, color);
        DrawSegment(handle, bendB, to, thickness, color);
    }

    private static void DrawSegment(DrawingHandleScreen handle, Vector2 a, Vector2 b, float thickness, Color color)
    {
        var half = new Vector2(thickness / 2);
        handle.DrawRect(new UIBox2(Vector2.Min(a, b) - half, Vector2.Max(a, b) + half), color);
    }

    protected override void KeyBindDown(GUIBoundKeyEventArgs args)
    {
        base.KeyBindDown(args);

        if (args.Function != EngineKeyFunctions.UIClick)
            return;

        _dragging = true;
        args.Handle();
    }

    protected override void KeyBindUp(GUIBoundKeyEventArgs args)
    {
        base.KeyBindUp(args);

        if (args.Function == EngineKeyFunctions.UIClick)
            _dragging = false;
    }

    protected override void MouseMove(GUIMouseMoveEventArgs args)
    {
        base.MouseMove(args);

        if (!_dragging)
            return;

        _pan += args.Relative;
        InvalidateArrange();
    }

    protected override void MouseWheel(GUIMouseWheelEventArgs args)
    {
        base.MouseWheel(args);

        var zoom = Math.Clamp(_zoom + MathF.Sign(args.Delta.Y) * ZoomStep, MinZoom, MaxZoom);
        args.Handle();

        if (MathHelper.CloseTo(zoom, _zoom))
            return;

        var cursor = args.RelativePosition - Size / 2;
        _pan = cursor - (cursor - _pan) * (zoom / _zoom);
        _zoom = zoom;
        InvalidateMeasure();
        InvalidateArrange();
    }

    protected override void ExitedTree()
    {
        base.ExitedTree();

        _dragging = false;
    }

    private readonly record struct Placement(Vector2 Position, bool Scaled, bool Auto);
}

public sealed class NodeTreeEdge(Control from, Control to)
{
    public readonly Control From = from;
    public readonly Control To = to;
    public Color Color;

    /// <summary>
    /// Routing waypoints in grid units (the same space as node positions), computed by
    /// <see cref="NodeTreeView.AutoLayout"/> for edges spanning multiple ranks. Null means the edge is
    /// drawn as a plain elbow between the two node centers.
    /// </summary>
    public IReadOnlyList<Vector2>? Waypoints;
}