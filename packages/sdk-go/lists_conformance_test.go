package webhookscc

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"testing"
	"time"

	"webhooks.cc/go/internal/conformance"
)

func TestListsConformance(t *testing.T) {
	var file struct {
		Version int `json:"version"`
		Vectors []struct {
			Name    string `json:"name"`
			Call    string `json:"call"`
			Options struct {
				Limit  int         `json:"limit"`
				Since  int64       `json:"since"`
				Cursor string      `json:"cursor"`
				Kind   RequestKind `json:"kind"`
				Bodies *bool       `json:"bodies"`
			} `json:"options"`
			Query    map[string]string `json:"query"`
			Answer   json.RawMessage   `json:"answer"`
			Expected struct {
				Body        *string `json:"body"`
				BodyOmitted bool    `json:"bodyOmitted"`
				Size        int     `json:"size"`
				LiveStatus  *int    `json:"liveStatus"`
			} `json:"expected"`
		} `json:"vectors"`
	}
	conformance.Load(t, "lists.json", &file)
	if file.Version != 1 {
		t.Fatalf("lists.json version %d; this test reads version 1", file.Version)
	}
	if len(file.Vectors) == 0 {
		t.Fatal("no vectors")
	}
	for _, vector := range file.Vectors {
		t.Run(vector.Name, func(t *testing.T) {
			paged := vector.Call == "listPaginated"
			path := "/api/endpoints/acme/requests"
			if paged {
				path += "/paginated"
			}
			want := url.Values{"extracts": {"true"}}
			for name, value := range vector.Query {
				want.Set(name, value)
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != path {
					t.Errorf("path %s, want %s", r.URL.Path, path)
				}
				if got := r.URL.Query(); !reflect.DeepEqual(got, want) {
					t.Errorf("query %v, want %v", got, want)
				}
				w.Header().Set("Content-Type", "application/json")
				items := []json.RawMessage{vector.Answer}
				if paged {
					_ = json.NewEncoder(w).Encode(map[string]any{"items": items, "cursor": "next", "hasMore": true})
				} else {
					_ = json.NewEncoder(w).Encode(items)
				}
			}))
			defer server.Close()
			client, err := New(WithAPIKey("whcc_conformance"), WithBaseURL(server.URL))
			if err != nil {
				t.Fatal(err)
			}

			opts := vector.Options
			withoutBodies := opts.Bodies != nil && !*opts.Bodies
			var requests []Request
			if paged {
				var page *RequestPage
				page, err = client.Requests.ListPage(context.Background(), "acme",
					PageOptions{Limit: opts.Limit, Cursor: opts.Cursor, Kind: opts.Kind, WithoutBodies: withoutBodies})
				if err == nil {
					requests = page.Items
				}
			} else {
				list := ListOptions{Limit: opts.Limit, Kind: opts.Kind, WithoutBodies: withoutBodies}
				if opts.Since != 0 {
					list.Since = time.UnixMilli(opts.Since)
				}
				requests, err = client.Requests.List(context.Background(), "acme", list)
			}
			if err != nil {
				t.Fatal(err)
			}
			if len(requests) != 1 {
				t.Fatalf("%d requests", len(requests))
			}

			got, expected := requests[0], vector.Expected
			body := ""
			if expected.Body != nil {
				body = *expected.Body
			}
			if got.Body != body || got.BodyOmitted != expected.BodyOmitted || got.Size != expected.Size {
				t.Errorf("body %q omitted %v size %d, want %q %v %d",
					got.Body, got.BodyOmitted, got.Size, body, expected.BodyOmitted, expected.Size)
			}
			if (got.LiveResponse == nil) != (expected.LiveStatus == nil) ||
				(got.LiveResponse != nil && got.LiveResponse.Status != *expected.LiveStatus) {
				t.Errorf("live response %+v", got.LiveResponse)
			}
		})
	}
}
